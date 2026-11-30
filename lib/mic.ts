/**
 * Moss Intelligence Core (MIC) consumer.
 *
 * Read-only access to signalmap canonical store + per-video analysis.
 * Embeddings are stripped at consume time — UI never needs 1536d vectors.
 *
 * Path resolution: env `MIC_DATA_PATH` points to the directory holding
 * `canonical-entities.json`, `canonical-topics.json`, `canonical-events.json`,
 * and the per-video `yt-*.json` files emitted by the SignalMap pipeline
 * (https://signalmap.moss.land — separate repo). Default: ./mic-data
 *
 * Canonical rows stream from versioned snapshots. Full per-video records and
 * the smaller metadata used to rank them have separate, bounded caches.
 */

import fs from "node:fs";
import path from "node:path";
import { cacheMicFile, forEachMicRow } from "./mic-files";

const MIC_DATA_PATH =
  process.env.MIC_DATA_PATH || path.join(process.cwd(), "mic-data");

// ─── types ────────────────────────────────────────────────────────────

export type EntityType = "person" | "org" | "country" | "concept" | "asset";

export type Entity = {
  id: string;
  label: string;
  aliases: string[];
  type: EntityType;
  videoCount: number;
  videoIds: string[];
  createdAt: string;
  updatedAt: string;
};

export type Topic = {
  id: string;
  label: string;
  aliases: string[];
  description?: string;
  videoCount: number;
  videoIds: string[];
  createdAt: string;
  updatedAt: string;
};

export type EventItem = {
  id: string;
  label: string;
  aliases: string[];
  dateHint: string | null;
  relatedEntityIds: string[];
  videoCount: number;
  videoIds: string[];
  createdAt: string;
  updatedAt: string;
};

export type VideoSource = {
  videoId: string;
  url: string;
};

export type VideoMeta = {
  title: string;
  author_name?: string;
  thumbnail_url?: string;
  duration_s?: number;
  published_at?: string;
  view_count?: number;
  channel_id?: string;
};

export type Stance = "agree" | "disagree" | "observe" | "neutral" | string;

export type VideoAnalysis = {
  summary_oneline?: string;
  claims?: string[] | { text?: string }[];
  quotes?: { text: string; ts_seconds?: number }[];
  topic_label?: string;
  topic_description?: string;
  stance?: Stance;
  stance_reason?: string;
  language?: "ko" | "en" | "mixed" | string;
  entities?: { name: string; type?: string }[];
  events?: { name: string; date_hint?: string | null }[];
};

export type VideoRecord = {
  source: VideoSource;
  meta: VideoMeta;
  analysis?: VideoAnalysis;
  canonical_topic_id?: string | null;
  canonical_entity_ids?: string[];
  canonical_event_ids?: string[];
};

export type PulseSource = {
  url: string;
  title?: string;
  publisher?: string;
  publishedAt?: string;
  excerpt?: string;
};

export type Pulse = {
  id: string;
  asset: string;
  assetLabel?: string;
  direction: "up" | "down" | string;
  magnitudePct: number;
  windowMinutes: number;
  detectedAt: string;
  priceFrom?: number;
  priceTo?: number;
  priceUnit?: string;
  summary: string;
  confidence: "speculative" | "discussed" | "reported" | "confirmed" | string;
  sources?: PulseSource[];
  synthesisState?: "raw" | "pending" | "enriched" | "reviewed" | string;
  verifiedAt?: string | null;
  verifiedSummary?: string | null;
  accuracy?: "matched" | "drifted" | "unconfirmed" | string;
};

// ─── canonical loaders (cached) ──────────────────────────────────────

type Cache<T> = { data: T; loadedAt: number };
export type PulseLoadDiagnostics = {
  invalidFiles: string[];
  duplicateIds: string[];
};
const TTL_MS = 5 * 60 * 1000;

let _pulsesCache: Cache<Pulse[]> | null = null;
let _pulseDiagnosticsCache: Cache<PulseLoadDiagnostics> | null = null;

function fresh<T>(c: Cache<T> | null): boolean {
  return !!c && Date.now() - c.loadedAt < TTL_MS;
}

function canonicalReader<T>(file: string) {
  return cacheMicFile(path.join(MIC_DATA_PATH, file), (p) => {
    const records: T[] = [];
    forEachMicRow(p, "items", (item) => {
      delete item.embedding;
      delete item.centroid;
      records.push(item as T);
    });
    return records;
  }, () => []);
}

export const getAllEntities = canonicalReader<Entity>("canonical-entities.json");
export const getAllTopics = canonicalReader<Topic>("canonical-topics.json");
export const getAllEvents = canonicalReader<EventItem>("canonical-events.json");

export function getEntity(id: string): Entity | null {
  return getAllEntities().find((e) => e.id === id) || null;
}

export function getTopic(id: string): Topic | null {
  return getAllTopics().find((t) => t.id === id) || null;
}

export function getEvent(id: string): EventItem | null {
  return getAllEvents().find((e) => e.id === id) || null;
}

export function getEntitiesByType(type: EntityType): Entity[] {
  return getAllEntities().filter((e) => e.type === type);
}

// ─── per-video reader ────────────────────────────────────────────────

class VideoLru<T> {
  private readonly entries = new Map<string, Cache<T> & { bytes: number }>();
  private bytes = 0;

  constructor(private readonly maxEntries: number, private readonly maxBytes: number) {}

  get(id: string): Cache<T> | undefined {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    if (Date.now() - entry.loadedAt >= 30 * 60_000) {
      this.bytes -= entry.bytes;
      return;
    }
    this.entries.set(id, entry);
    return entry;
  }

  // Called after a miss, so the key is not already part of the byte total.
  put(id: string, entry: Cache<T>, bytes: number) {
    if (bytes > this.maxBytes) return;
    while (this.entries.size >= this.maxEntries || this.bytes + bytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value!;
      this.bytes -= this.entries.get(oldest)!.bytes;
      this.entries.delete(oldest);
    }
    this.entries.set(id, { ...entry, bytes });
    this.bytes += bytes;
  }
}

const videoCache = new VideoLru<VideoRecord>(512, 16 * 1024 * 1024);
type VideoFacts = {
  published?: string;
  entities?: string[];
  topic?: string | null;
  events?: string[];
};
const videoFactsCache = new VideoLru<VideoFacts>(16_384, 8 * 1024 * 1024);

function readVideo(videoId: string): Cache<VideoRecord> | null {
  const cached = videoCache.get(videoId);
  if (cached) return cached;
  const p = path.join(MIC_DATA_PATH, `yt-${videoId}.json`);
  try {
    const bytes = fs.readFileSync(p);
    const record = JSON.parse(bytes.toString("utf8")) as VideoRecord & { embedding?: unknown };
    delete record.embedding;
    const entry = { data: record, loadedAt: Date.now() };
    videoCache.put(videoId, entry, bytes.length);
    return entry;
  } catch {
    return null;
  }
}

export function getVideo(videoId: string): VideoRecord | null {
  return readVideo(videoId)?.data ?? null;
}

function getVideoFacts(videoId: string): VideoFacts | null {
  const cached = videoFactsCache.get(videoId);
  if (cached) return cached.data;
  const entry = readVideo(videoId);
  if (!entry) return null;
  const v = entry.data;
  // Detach strings from the original, much larger JSON buffer. The metadata
  // cache then retains only the small fields used across ranking and co-mentions.
  const json = JSON.stringify({
    published: v.meta?.published_at,
    entities: v.canonical_entity_ids, topic: v.canonical_topic_id, events: v.canonical_event_ids,
  });
  const facts: VideoFacts = JSON.parse(json);
  videoFactsCache.put(videoId, { data: facts, loadedAt: entry.loadedAt }, json.length * 2);
  return facts;
}

/**
 * One row per analysed video, from SignalMap's `_signalmap.json` index —
 * title, channel, publishedAt, category and the analysis one-liner/claims/
 * quotes, WITHOUT the transcript or embedding.
 *
 * This is the only way to ask "what was published on day X" without opening
 * every `yt-*.json` file. Stream and cache rows from the aggregate,
 * refreshing only when the source file changes.
 */
export type VideoIndexEntry = {
  videoId: string;
  channelName?: string;
  channelId?: string;
  category?: string;
  videoTitle?: string;
  publishedAt?: string;
  topicLabel?: string;
  summaryOneline?: string;
  stance?: string;
  claims?: unknown[];
  quotes?: { text?: string; ts_seconds?: number }[];
};

const readVideoIndex = cacheMicFile(path.join(MIC_DATA_PATH, "_signalmap.json"), (file) => {
  const rows: VideoIndexEntry[] = [];
  forEachMicRow(file, "videos", (row) => {
    delete row.embedding;
    rows.push(row as VideoIndexEntry);
  });
  return rows;
}, () => []);

export function getVideoIndex(): VideoIndexEntry[] {
  try {
    return readVideoIndex();
  } catch {
    // A first read can race an upstream rewrite.
    return [];
  }
}

/** Videos whose publishedAt falls in [start, end) (epoch ms). Newest first. */
export function getVideosPublishedBetween(start: number, end: number): VideoIndexEntry[] {
  return getVideoIndex()
    .filter((v) => {
      if (!v.publishedAt) return false;
      const t = Date.parse(v.publishedAt);
      return Number.isFinite(t) && t >= start && t < end;
    })
    .sort((a, b) => Date.parse(b.publishedAt!) - Date.parse(a.publishedAt!));
}

/** Rank lightweight metadata before opening the few full records a caller needs. */
export function latestVideos(videoIds: string[], limit: number): VideoRecord[] {
  const ranked: { id: string; time: number }[] = [];
  for (const id of videoIds) {
    const facts = getVideoFacts(id);
    if (facts) ranked.push({ id, time: facts.published ? Date.parse(facts.published) : 0 });
  }
  ranked.sort((a, b) => b.time - a.time);
  const videos: VideoRecord[] = [];
  // Scan beyond the limit when a file was removed since its metadata was cached.
  for (const row of ranked) {
    if (videos.length === limit) break;
    const record = getVideo(row.id);
    if (record) videos.push(record);
  }
  return videos.slice(0, limit);
}

export function getVideosForEntity(entityId: string, limit = 12): VideoRecord[] {
  return latestVideos(getEntity(entityId)?.videoIds ?? [], limit);
}

export function getVideosForTopic(topicId: string, limit = 12): VideoRecord[] {
  return latestVideos(getTopic(topicId)?.videoIds ?? [], limit);
}

export function getVideosForEvent(eventId: string, limit = 12): VideoRecord[] {
  return latestVideos(getEvent(eventId)?.videoIds ?? [], limit);
}

// ─── stance distribution ─────────────────────────────────────────────

export type StanceDistribution = {
  agree: number;
  disagree: number;
  observe: number;
  neutral: number;
  total: number;
  /** 0-100, higher = more divergent (closer to 50/50 split). */
  divergenceScore: number;
};

export function stanceDistribution(videos: VideoRecord[]): StanceDistribution {
  const dist = { agree: 0, disagree: 0, observe: 0, neutral: 0, total: 0 };
  for (const v of videos) {
    const s = v.analysis?.stance;
    if (s === "agree") dist.agree++;
    else if (s === "disagree") dist.disagree++;
    else if (s === "observe") dist.observe++;
    else dist.neutral++;
    dist.total++;
  }
  // divergence score: if agree+disagree are balanced and high vs total, it's
  // divergent. Normalize to 0-100. Pure consensus → 0, perfect 50/50 → 100.
  const agreePct = dist.total ? dist.agree / dist.total : 0;
  const disagreePct = dist.total ? dist.disagree / dist.total : 0;
  const opposed = Math.min(agreePct, disagreePct);
  const opposedTotal = agreePct + disagreePct;
  const divergenceScore = opposedTotal === 0
    ? 0
    : Math.round((opposed / Math.max(opposedTotal, 0.0001)) * 200);
  return { ...dist, divergenceScore: Math.min(100, divergenceScore) };
}

// ─── pulses ──────────────────────────────────────────────────────────

/** Read only records that already existed when a missed brief was due. */
export function getVideoAsOf(videoId: string, cutoff: number): VideoRecord | null {
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return null;
  const file = path.join(MIC_DATA_PATH, `yt-${videoId}.json`);
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat || stat.mtimeMs > cutoff) return null;
  return getVideo(videoId);
}

export function getAllPulses(archiveWindow?: { start: number; cutoff: number }): Pulse[] {
  if (!archiveWindow && fresh(_pulsesCache)) return _pulsesCache!.data;
  const dir = path.join(MIC_DATA_PATH, "pulses");
  if (!fs.existsSync(dir)) {
    if (archiveWindow) return [];
    const loadedAt = Date.now();
    _pulsesCache = { data: [], loadedAt };
    _pulseDiagnosticsCache = {
      data: { invalidFiles: [], duplicateIds: [] },
      loadedAt,
    };
    return [];
  }
  const files = fs
    .readdirSync(dir)
    .filter((f) => !f.startsWith(".") && f.endsWith(".json"));
  const pulses: Pulse[] = [];
  const invalidFiles: string[] = [];
  const duplicateIds = new Set<string>();
  const seenIds = new Set<string>();
  for (const f of files) {
    try {
      const file = path.join(dir, f);
      if (archiveWindow) {
        const { mtimeMs } = fs.statSync(file);
        if (mtimeMs < archiveWindow.start || mtimeMs > archiveWindow.cutoff) continue;
      }
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (
        !raw ||
        typeof raw.id !== "string" ||
        !raw.id.trim() ||
        typeof raw.asset !== "string" ||
        !raw.asset.trim() ||
        typeof raw.detectedAt !== "string" ||
        !Number.isFinite(Date.parse(raw.detectedAt)) ||
        typeof raw.direction !== "string" ||
        !raw.direction.trim() ||
        typeof raw.magnitudePct !== "number" ||
        !Number.isFinite(raw.magnitudePct) ||
        typeof raw.summary !== "string" ||
        !raw.summary.trim() ||
        (raw.priceFrom != null &&
          (typeof raw.priceFrom !== "number" ||
            !Number.isFinite(raw.priceFrom))) ||
        (raw.priceTo != null &&
          (typeof raw.priceTo !== "number" || !Number.isFinite(raw.priceTo))) ||
        (raw.sources != null &&
          (!Array.isArray(raw.sources) ||
            !raw.sources.every(
              (source: unknown) =>
                !!source &&
                typeof source === "object" &&
                typeof (source as { url?: unknown }).url === "string" &&
                !!(source as { url: string }).url.trim()
            )))
      ) {
        invalidFiles.push(f);
        continue;
      }
      if (seenIds.has(raw.id)) {
        duplicateIds.add(raw.id);
        continue;
      }
      seenIds.add(raw.id);
      pulses.push(raw as Pulse);
    } catch {
      invalidFiles.push(f);
    }
  }
  pulses.sort(
    (a, b) => Date.parse(b.detectedAt) - Date.parse(a.detectedAt)
  );
  // A historical subset must never replace the complete live cache.
  if (archiveWindow) return pulses;
  const loadedAt = Date.now();
  const diagnostics: PulseLoadDiagnostics = {
    invalidFiles,
    duplicateIds: [...duplicateIds].sort(),
  };
  _pulsesCache = { data: pulses, loadedAt };
  _pulseDiagnosticsCache = { data: diagnostics, loadedAt };
  if (invalidFiles.length || duplicateIds.size) {
    // Rejected files vanish from every pulse surface (/pulse, asset pages,
    // /api/pulse/active.json, briefs). Say so once per (re)load so the web
    // side is not silent; the generator additionally fails closed.
    console.warn(
      `[mic] pulses: dropped ${formatPulseLoadDiagnostics(diagnostics)}`
    );
  }
  return pulses;
}

export function getPulseLoadDiagnostics(): PulseLoadDiagnostics {
  getAllPulses();
  const diagnostics = _pulseDiagnosticsCache?.data ?? {
    invalidFiles: [],
    duplicateIds: [],
  };
  return {
    invalidFiles: [...diagnostics.invalidFiles],
    duplicateIds: [...diagnostics.duplicateIds],
  };
}

/** Human-readable summary of pulse loader rejections, capped at `max` names
 *  per category so a bad batch does not flood logs. */
export function formatPulseLoadDiagnostics(
  d: PulseLoadDiagnostics,
  max = 20
): string {
  const list = (xs: string[]) =>
    xs.length
      ? ` [${xs.slice(0, max).join(", ")}${xs.length > max ? `, +${xs.length - max} more` : ""}]`
      : "";
  return (
    `invalid_files=${d.invalidFiles.length}${list(d.invalidFiles)} ` +
    `duplicate_ids=${d.duplicateIds.length}${list(d.duplicateIds)}`
  );
}

export function getPulse(id: string): Pulse | null {
  return getAllPulses().find((p) => p.id === id) || null;
}

/** Active = detected within last N hours and synthesisState is enriched/reviewed. */
export function getActivePulses(withinHours = 24): Pulse[] {
  const cutoff = Date.now() - withinHours * 3600_000;
  return getAllPulses().filter((p) => Date.parse(p.detectedAt) >= cutoff);
}

// ─── helpers for asset symbol mapping ────────────────────────────────

// Asset entities — slug → entity id mapping.
// Convention: /asset/btc → entity id "bitcoin"; /asset/eth → "ethereum".
const ASSET_SLUG_MAP: Record<string, string> = {
  btc: "bitcoin",
  bitcoin: "bitcoin",
  eth: "ethereum",
  ethereum: "ethereum",
  sol: "solana",
  solana: "solana",
  moc: "mossland",
  mossland: "mossland",
  doge: "dogecoin",
  dogecoin: "dogecoin",
  xrp: "xrp",
  ada: "cardano",
  cardano: "cardano",
};

/**
 * Known asset stubs — display these even if signalmap canonical doesn't have
 * them yet. Provides stable URLs (영구 URL 약속, alpha_dev_plan §2.4).
 * `videoCount: 0` triggers noindex via quality_score gating.
 */
const ASSET_STUBS: Record<string, Pick<Entity, "id" | "label" | "aliases" | "type">> = {
  ethereum: {
    id: "ethereum",
    label: "이더리움",
    aliases: ["Ethereum", "ETH"],
    type: "asset",
  },
  mossland: {
    id: "mossland",
    label: "Mossland (MOC)",
    aliases: ["MOC", "Moss Coin", "모스랜드", "모스코인"],
    type: "asset",
  },
  solana: {
    id: "solana",
    label: "솔라나",
    aliases: ["Solana", "SOL"],
    type: "asset",
  },
  dogecoin: {
    id: "dogecoin",
    label: "도지코인",
    aliases: ["Dogecoin", "DOGE"],
    type: "asset",
  },
  xrp: {
    id: "xrp",
    label: "XRP (리플)",
    aliases: ["Ripple", "리플"],
    type: "asset",
  },
  cardano: {
    id: "cardano",
    label: "카르다노",
    aliases: ["Cardano", "ADA"],
    type: "asset",
  },
};

export function entityIdFromAssetSlug(slug: string): string {
  const lower = slug.toLowerCase();
  return ASSET_SLUG_MAP[lower] || lower;
}

export function assetSlugFromEntity(entity: Entity): string {
  const lower = entity.id.toLowerCase();
  for (const [slug, id] of Object.entries(ASSET_SLUG_MAP)) {
    if (id === lower && slug.length <= 4) return slug;
  }
  return lower;
}

/**
 * Resolve asset entity, falling back to stub if signalmap canonical
 * doesn't have it yet. Stubs have videoCount=0 → noindex.
 */
export function getAssetOrStub(slug: string): Entity | null {
  const id = entityIdFromAssetSlug(slug);
  const real = getEntity(id);
  if (real && real.type === "asset") return real;

  const stub = ASSET_STUBS[id];
  if (stub) {
    const now = new Date().toISOString();
    return {
      ...stub,
      videoCount: 0,
      videoIds: [],
      createdAt: now,
      updatedAt: now,
    };
  }
  return null;
}

export function getAssetEntities(): Entity[] {
  return getEntitiesByType("asset");
}

/**
 * Asset entities that exist only as stubs — a live page (price, pulses,
 * permanent URL) that the upstream canonical store has no row for yet.
 *
 * `getAllEntities()` reads canonical only, so anything callers build from it
 * cannot see these at all. That is why the persona candidate pool never
 * contained ethereum despite a dozen live pulses on its page: not a threshold
 * problem, an enumeration one. Callers still decide whether a given stub has
 * enough on the page to be worth using.
 */
export function getStubAssetEntities(): Entity[] {
  const canonical = new Set(getAllEntities().map((e) => e.id));
  return Object.keys(ASSET_STUBS)
    .filter((id) => !canonical.has(id))
    .map((id) => getAssetOrStub(id))
    .filter((e): e is Entity => e !== null);
}

// ─── co-mention helpers ──────────────────────────────────────────────

/** Top N entities co-mentioned with the focal entity (excludes self). */
export function getCoMentionedEntities(
  focalEntityId: string,
  limit = 12
): { entity: Entity; count: number }[] {
  const ent = getEntity(focalEntityId);
  if (!ent) return [];
  const counts = new Map<string, number>();
  for (const vid of ent.videoIds) {
    const v = getVideoFacts(vid);
    if (!v) continue;
    for (const eid of v.entities || []) {
      if (eid === focalEntityId) continue;
      counts.set(eid, (counts.get(eid) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([id, count]) => ({ entity: getEntity(id), count }))
    .filter((x): x is { entity: Entity; count: number } => !!x.entity)
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
}

/** Top N topics co-mentioned with focal entity. */
export function getCoMentionedTopics(
  focalEntityId: string,
  limit = 6
): { topic: Topic; count: number }[] {
  const ent = getEntity(focalEntityId);
  if (!ent) return [];
  const counts = new Map<string, number>();
  for (const vid of ent.videoIds) {
    const v = getVideoFacts(vid);
    if (!v?.topic) continue;
    counts.set(
      v.topic,
      (counts.get(v.topic) || 0) + 1
    );
  }
  return [...counts.entries()]
    .map(([id, count]) => ({ topic: getTopic(id), count }))
    .filter((x): x is { topic: Topic; count: number } => !!x.topic)
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
}

/** Top N events co-mentioned with focal entity. */
export function getCoMentionedEvents(
  focalEntityId: string,
  limit = 6
): { event: EventItem; count: number }[] {
  const ent = getEntity(focalEntityId);
  if (!ent) return [];
  const counts = new Map<string, number>();
  for (const vid of ent.videoIds) {
    const v = getVideoFacts(vid);
    if (!v) continue;
    for (const eid of v.events || []) {
      counts.set(eid, (counts.get(eid) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([id, count]) => ({ event: getEvent(id), count }))
    .filter((x): x is { event: EventItem; count: number } => !!x.event)
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
}

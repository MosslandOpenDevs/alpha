/**
 * LLM 클라이언트 — xAI Grok (기본) 또는 Claude.
 *
 * env: AI_PROVIDER=grok   → GROK_API_KEY, GROK_MODEL (default: grok-4-1-fast-non-reasoning)
 *      AI_PROVIDER=claude → ANTHROPIC_API_KEY, CLAUDE_MODEL (default: claude-haiku-5-5)
 *
 * 비용 추적: 모든 호출이 ai_runs 테이블에 cost_usd로 기록 (W1 캐시 §1.3).
 */

import crypto from "node:crypto";
import { claudeCompletion } from "./claude";
import { getDb } from "./db";
import { kstClock, kstDayBounds } from "./kst";
import type { LengthCheck } from "./length-check";

const GROK_API_BASE = "https://api.x.ai/v1";

type AiProvider = "grok" | "claude";

function resolveProvider(): AiProvider {
  const value = process.env.AI_PROVIDER?.trim() || "grok";
  // A typo must not silently keep billing the provider we meant to leave.
  if (value !== "grok" && value !== "claude") {
    throw new Error(`AI_PROVIDER must be "grok" or "claude", got "${value}"`);
  }
  return value;
}

export const AI_PROVIDER = resolveProvider();
export const AI_LABEL = AI_PROVIDER === "claude" ? "Claude" : "Grok";
const DEFAULT_MODEL =
  AI_PROVIDER === "claude"
    ? process.env.CLAUDE_MODEL || "claude-haiku-5-5"
    : process.env.GROK_MODEL || "grok-4-1-fast-non-reasoning";

// xAI grok-4-1-fast-non-reasoning pricing (per 1M tokens, 추정)
// 정확 가격은 xAI 공식 문서 — 변동 시 갱신
const PRICING = {
  inputUsdPerMillion: 0.2,
  outputUsdPerMillion: 0.5,
};

/** Claude list prices per 1M tokens: https://platform.claude.com/docs/en/about-claude/pricing */
export function claudeCostUsd(model: string, inputTokens: number, outputTokens: number): number {
  let price: [number, number];
  if (model.startsWith("claude-haiku-5-5")) {
    // The whole request moves to the higher card once the prompt passes 100K.
    price = inputTokens > 100_000 ? [0.5, 2.5] : [0.1, 0.5];
  } else if (model.startsWith("claude-sonnet-5")) {
    price = [2, 10];
  } else {
    // Unknown models are priced as Opus 5.6 so the daily spend cap errs early.
    price = [4, 20];
  }
  return (inputTokens * price[0] + outputTokens * price[1]) / 1_000_000;
}

const API_KEY_NAME = AI_PROVIDER === "claude" ? "ANTHROPIC_API_KEY" : "GROK_API_KEY";
export const AI_AVAILABLE = !!process.env[API_KEY_NAME];

export type ChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type ChatOptions = {
  model?: string;
  maxTokens?: number;
  temperature?: number;
  /** 캐시 무효화에 사용 (프롬프트 변경 시 bump) */
  promptVersion?: string;
  /** Reject malformed model output before it can enter the shared cache. */
  validateContent?: (content: string) => void;
  /** Claude only: lists what breaks the prompt's length limits. See shorten(). */
  lengthCheck?: LengthCheck;
};

export type ChatResult = {
  content: string;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  costUsd: number;
  cacheHit: boolean;
};

function hashInput(model: string, promptVersion: string, messages: ChatMessage[]): string {
  return crypto
    .createHash("sha256")
    .update(model)
    .update("|")
    .update(promptVersion)
    .update("|")
    .update(JSON.stringify(messages))
    .digest("hex");
}

function ensureAiRunsTable() {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS alpha_ai_runs (
      id TEXT PRIMARY KEY,
      input_hash TEXT NOT NULL,
      model TEXT NOT NULL,
      prompt_version TEXT NOT NULL,
      output_text TEXT NOT NULL,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cost_usd REAL,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_alpha_ai_runs_hash
      ON alpha_ai_runs(input_hash);
    -- todayAiSpendUsd() filters on created_at; without this it is a full scan
    -- of an unbounded response cache.
    CREATE INDEX IF NOT EXISTS idx_alpha_ai_runs_created
      ON alpha_ai_runs(created_at);
  `);
}

function readCache(inputHash: string): {
  content: string;
  usage?: ChatResult["usage"];
  costUsd: number;
} | null {
  ensureAiRunsTable();
  const row = getDb()
    .prepare(
      `SELECT output_text, input_tokens, output_tokens, cost_usd
       FROM alpha_ai_runs WHERE input_hash = ?`
    )
    .get(inputHash) as
    | {
        output_text: string;
        input_tokens: number | null;
        output_tokens: number | null;
        cost_usd: number | null;
      }
    | undefined;
  if (!row) return null;
  return {
    content: row.output_text,
    usage:
      row.input_tokens != null && row.output_tokens != null
        ? {
            prompt_tokens: row.input_tokens,
            completion_tokens: row.output_tokens,
            total_tokens: row.input_tokens + row.output_tokens,
          }
        : undefined,
    costUsd: row.cost_usd || 0,
  };
}

function writeCache(args: {
  inputHash: string;
  model: string;
  promptVersion: string;
  output: string;
  usage?: ChatResult["usage"];
  costUsd: number;
}) {
  ensureAiRunsTable();
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO alpha_ai_runs
        (id, input_hash, model, prompt_version, output_text,
         input_tokens, output_tokens, cost_usd, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      args.inputHash,
      args.inputHash,
      args.model,
      args.promptVersion,
      args.output,
      args.usage?.prompt_tokens ?? null,
      args.usage?.completion_tokens ?? null,
      args.costUsd,
      new Date().toISOString()
    );
}

async function grokCompletion(
  model: string,
  messages: ChatMessage[],
  opts: ChatOptions
): Promise<{ content: string; usage?: ChatResult["usage"] }> {
  const body = {
    model,
    messages,
    temperature: opts.temperature ?? 0.3,
    max_tokens: opts.maxTokens ?? 800,
  };

  const res = await fetch(`${GROK_API_BASE}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.GROK_API_KEY}`,
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Grok API ${res.status}: ${text.slice(0, 500)}`);
  }

  const data = (await res.json()) as {
    choices: { message: { content: string } }[];
    usage?: ChatResult["usage"];
  };
  return { content: data.choices[0]?.message?.content || "", usage: data.usage };
}

const LENGTH_NOTE =
  "글자 수 한도(≤N자)는 공백을 포함한 상한이다. 한도의 80% 안팎으로 짧게 쓴다.";

/** Appended before hashing, so Grok's messages and cache keys stay as they were. */
function withLengthNote(messages: ChatMessage[]): ChatMessage[] {
  return [...messages, { role: "system", content: LENGTH_NOTE }];
}

/**
 * Asks once for a shorter answer when the first one breaks a limit. Whichever
 * answer has fewer problems is kept, and never cut: a sentence chopped at the
 * limit reads worse than one a few characters over it.
 */
async function shorten(
  first: ChatResult,
  model: string,
  messages: ChatMessage[],
  opts: ChatOptions,
  check: LengthCheck
): Promise<ChatResult> {
  let problems: string[];
  try {
    problems = check(first.content);
  } catch {
    return first; // Malformed: the caller's own parser reports it.
  }
  if (problems.length === 0) return first;

  let retry: Awaited<ReturnType<typeof claudeCompletion>>;
  try {
    retry = await claudeCompletion(
      model,
      [
        ...messages,
        { role: "assistant", content: first.content },
        {
          role: "user",
          content: [
            "다음을 고쳐 같은 형식으로 전체를 다시 출력:",
            ...problems.map((p) => `- ${p}`),
            "사실·수치·추정형 표현, 항목 수와 나머지 내용은 바꾸지 않는다.",
          ].join("\n"),
        },
      ],
      opts.maxTokens ?? 800
    );
  } catch (error) {
    // The first answer is usable, so a failed rewrite must not lose it.
    console.warn(`[ai] rewrite failed, keeping the first answer: ${(error as Error).message}`);
    return first;
  }

  let better = false;
  try {
    opts.validateContent?.(retry.content);
    better = check(retry.content).length < problems.length;
  } catch {
    // A malformed rewrite loses to the first answer.
  }
  const before = first.usage;
  return {
    ...first,
    content: better ? retry.content : first.content,
    // Both calls are billed, whichever answer is kept.
    costUsd:
      first.costUsd +
      claudeCostUsd(model, retry.usage.prompt_tokens, retry.usage.completion_tokens),
    usage: before && {
      prompt_tokens: before.prompt_tokens + retry.usage.prompt_tokens,
      completion_tokens: before.completion_tokens + retry.usage.completion_tokens,
      total_tokens: before.total_tokens + retry.usage.total_tokens,
    },
  };
}

export async function chat(
  input: ChatMessage[],
  opts: ChatOptions = {}
): Promise<ChatResult> {
  if (!AI_AVAILABLE) {
    throw new Error(`${API_KEY_NAME} not set`);
  }

  const model = opts.model || DEFAULT_MODEL;
  const lengthCheck = AI_PROVIDER === "claude" ? opts.lengthCheck : undefined;
  const messages = lengthCheck ? withLengthNote(input) : input;
  const promptVersion = opts.promptVersion || "v1";
  const inputHash = hashInput(model, promptVersion, messages);

  const cached = readCache(inputHash);
  if (cached) {
    try {
      opts.validateContent?.(cached.content);
      return { ...cached, cacheHit: true };
    } catch {
      // A validator introduced after an older run may discover a poisoned
      // cache entry. Keep it for provenance until a validated fresh response
      // atomically replaces this exact prompt hash below.
    }
  }

  const { content, usage } =
    AI_PROVIDER === "claude"
      ? await claudeCompletion(model, messages, opts.maxTokens ?? 800)
      : await grokCompletion(model, messages, opts);
  opts.validateContent?.(content);
  const costUsd = !usage
    ? 0
    : AI_PROVIDER === "claude"
      ? claudeCostUsd(model, usage.prompt_tokens, usage.completion_tokens)
      : (usage.prompt_tokens * PRICING.inputUsdPerMillion +
          usage.completion_tokens * PRICING.outputUsdPerMillion) /
        1_000_000;

  const first: ChatResult = { content, usage, costUsd, cacheHit: false };
  const result = lengthCheck
    ? await shorten(first, model, messages, opts, lengthCheck)
    : first;

  writeCache({
    inputHash,
    model,
    promptVersion,
    output: result.content,
    usage: result.usage,
    costUsd: result.costUsd,
  });

  return result;
}

/**
 * Today's (KST) non-cached AI spend — **every** caller, not just crons.
 *
 * Cron scripts never call `addCost()`: that counter enforces the per-IP and
 * global ceiling on *user-facing* endpoints, and charging unattended pipeline
 * work against it would let a busy morning of crons lock /api/ask out for real
 * visitors. But leaving pipeline spend uncounted meant /health read
 * "$0.0000 today · 0 calls" after every paid cron.
 *
 * `alpha_ai_runs` has no caller column, so this total includes /api/ask and
 * MCP traffic as well — those are also metered separately by `addCost()`, so
 * the two figures on /health overlap and must not be added together. Labelled
 * accordingly there. Cache hits add nothing (unique index on input_hash), and
 * scripts/audit-auto.ts bills OpenAI directly without passing through
 * `chat()`, so its spend is not represented at all.
 */
export function todayAiSpendUsd(): { costUsd: number; runCount: number } {
  ensureAiRunsTable();
  const { start } = kstDayBounds(kstClock().date);
  const row = getDb()
    .prepare(
      `SELECT COALESCE(SUM(cost_usd), 0) AS cost, COUNT(*) AS n
       FROM alpha_ai_runs WHERE created_at >= ?`
    )
    .get(new Date(start).toISOString()) as { cost: number; n: number };
  return { costUsd: row.cost, runCount: row.n };
}

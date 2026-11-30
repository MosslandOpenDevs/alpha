import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, it } from "node:test";
import Database from "better-sqlite3";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alpha-cron-recovery-"));
const date = "2026-11-12";
const detectedAt = date + "T09:00:00Z";
const cutoff = Date.parse("2026-11-12T23:30:00Z");
const pulses = path.join(dir, "pulses");
const pulse = (id: string) => ({
  id, asset: id, detectedAt, direction: "up", magnitudePct: 2, summary: "source",
  priceFrom: 100, priceTo: 102, windowMinutes: 5, confidence: "reported",
});
let brief: typeof import("../lib/brief");

before(async () => {
  process.env.MIC_DATA_PATH = dir;
  process.env.DB_PATH = path.join(dir, "brief.sqlite");
  fs.mkdirSync(pulses);
  for (const asset of ["a", "b"]) {
    const file = path.join(pulses, asset + ".json");
    fs.writeFileSync(file, JSON.stringify(pulse(asset)));
    const stamp = new Date(cutoff + (asset === "a" ? -1000 : 1000));
    fs.utimesSync(file, stamp, stamp);
  }
  brief = await import("../lib/brief");
});

after(() => fs.rmSync(dir, { recursive: true, force: true }));

it("prioritizes yesterday and fills one gap within the English translation window", () => {
  const present = (date: string) => !["2026-11-17", "2026-11-18", "2026-11-21", "2026-11-29"].includes(date);
  assert.deepEqual(brief.missingScheduledBriefs("2026-11-29", present), ["2026-11-29", "2026-11-17"]);
  assert.deepEqual(brief.missingScheduledBriefs("2026-11-29", (d) => d !== "2026-11-16"), []);
});

it("uses only contemporaneous archives for catch-up and retains the full live pulse cache", () => {
  const id = "archive1234";
  const file = path.join(dir, "yt-" + id + ".json");
  fs.writeFileSync(file, JSON.stringify({
    meta: { title: "DAY TITLE", author_name: "station", published_at: detectedAt },
    analysis: { summary_oneline: "DAY SUMMARY", claims: ["DAY CLAIM"] },
  }));
  const then = new Date(cutoff - 1_000);
  fs.utimesSync(file, then, then);
  fs.writeFileSync(path.join(dir, "_signalmap.json"), JSON.stringify({ videos: [{
    videoId: id, publishedAt: detectedAt, videoTitle: "코스피 금리", summaryOneline: "LATER INDEX",
  }] }));
  const input = brief.buildBriefInputs(date, true);
  assert.equal(input.counts.pulses, 1);
  assert.match(input.videoLines.join(" "), /DAY SUMMARY/);
  assert.equal(JSON.stringify(input).includes("LATER INDEX"), false);
  assert.deepEqual(input.macroLines, []);
  assert.equal(brief.buildBriefInputs(date).counts.pulses, 2);
});

for (const [scenario, calls, status] of [
  ["recovers", 3, "ok"], ["always-malformed", 3, "error"], ["upstream-503", 2, "error"],
] as const) {
  it(`why-moved ${scenario} makes ${calls} provider attempts across two articles`, () => {
    const dbFile = path.join(dir, scenario + ".sqlite");
    const mock = `
      let count = 0;
      globalThis.fetch = async () => {
        console.log("fake-provider-call");
        count++;
        if (process.env.SCENARIO === "upstream-503") return new Response("", {status: 503});
        const article = process.env.SCENARIO === "recovers" && count > 1
          ? { oneLine: "headline", why: "detail", points: ["first", "second", "third"] } : {};
        return Response.json({choices: [{message: {content: JSON.stringify(article)}}]});
      };
    `;
    const run = spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(mock),
      "--import", "tsx", "scripts/generate-why-moved.ts"], {
      encoding: "utf8",
      env: { ...process.env, DB_PATH: dbFile, MIC_DATA_PATH: dir, GROK_API_KEY: "test", SCENARIO: scenario },
    });
    assert.equal(run.status, status === "ok" ? 0 : 1, run.stderr);
    assert.equal(run.stdout.match(/fake-provider-call/g)?.length, calls);
    const db = new Database(dbFile, { readonly: true });
    try {
      assert.deepEqual(db.prepare("SELECT last_status FROM alpha_cron_heartbeats WHERE name=?")
        .get("alpha-why-moved-cron"), { last_status: status });
    } finally {
      db.close();
    }
  });
}

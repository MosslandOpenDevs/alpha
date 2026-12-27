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
  process.env.GROK_API_KEY = "test";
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

it("keeps invalid briefs out of the response cache and replaces a legacy invalid hit", async (t) => {
  const valid = { oneLine: "headline", why: "detail", points: ["one", "two", "three"] };
  let content = JSON.stringify({ points: ["short"] });
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ choices: [{ message: { content } }] })
  );
  const generate = () => brief.generateBriefSummary(date, { historical: true, onlyIfMissing: true });
  const db = new Database(process.env.DB_PATH!);
  try {
    await assert.rejects(generate, /Too few points/);
    const count = db.prepare("SELECT COUNT(*) AS n FROM alpha_ai_runs");
    assert.deepEqual(count.get(), { n: 0 });
    assert.equal(brief.getBriefSummary(date), null);
    content = JSON.stringify(valid);
    assert.equal((await generate()).summary.oneLine, "headline");

    // Recreate the pre-validation state: an unusable cached response and no
    // published brief. A catch-up must fetch once and replace the same hash.
    db.prepare("DELETE FROM alpha_brief_summaries WHERE date = ?").run(date);
    db.prepare("UPDATE alpha_ai_runs SET output_text = ?").run("truncated JSON");
    content = JSON.stringify({ ...valid, oneLine: "recovered" });
    assert.equal((await generate()).summary.oneLine, "recovered");
    assert.deepEqual(count.get(), { n: 1 });
    assert.deepEqual(db.prepare("SELECT output_text FROM alpha_ai_runs").get(), { output_text: content });
    assert.equal(fetch.mock.callCount(), 3);
    assert.equal((await generate()).cacheHit, true);
    assert.equal(fetch.mock.callCount(), 3);
  } finally {
    db.close();
  }
});

// Both providers, because the box runs one and can be switched back to the
// other. The script reads .env.local from the working directory, so the
// provider is set here: a variable that is set beats the file, and the result
// no longer depends on what the box's file says.
//
// A 503 costs Grok one call per article. The Anthropic SDK retries it twice
// first, so Claude makes three.
for (const provider of ["grok", "claude"] as const) {
  for (const [scenario, calls, status] of [
    ["recovers", 3, "ok"], ["always-malformed", 3, "error"],
    ["upstream-503", provider === "claude" ? 6 : 2, "error"],
  ] as const) {
    it(`why-moved ${scenario} makes ${calls} ${provider} attempts across two articles`, () => {
      const dbFile = path.join(dir, provider + "-" + scenario + ".sqlite");
      const mock = `
        let count = 0;
        globalThis.fetch = async () => {
          console.log("fake-provider-call");
          count++;
          if (process.env.SCENARIO === "upstream-503") return new Response("", {status: 503});
          const article = process.env.SCENARIO === "recovers" && count > 1
            ? { oneLine: "headline", why: "detail", points: ["first", "second", "third"] } : {};
          const text = JSON.stringify(article);
          return Response.json(process.env.AI_PROVIDER === "claude"
            ? { id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5",
                content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null,
                usage: { input_tokens: 1, output_tokens: 1 } }
            : { choices: [{ message: { content: text } }] });
        };
      `;
      const run = spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(mock),
        "--import", "tsx", "scripts/generate-why-moved.ts"], {
        encoding: "utf8",
        env: {
          ...process.env, DB_PATH: dbFile, MIC_DATA_PATH: dir, SCENARIO: scenario,
          AI_PROVIDER: provider, GROK_API_KEY: "test", ANTHROPIC_API_KEY: "test",
        },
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
}

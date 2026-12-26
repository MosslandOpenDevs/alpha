import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, it } from "node:test";
import { answerCheck, jsonLengthCheck } from "../lib/length-check";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alpha-claude-"));
const realFetch = globalThis.fetch;
let grok: typeof import("../lib/grok");
let calls: { url: string; body: Record<string, unknown> }[] = [];

let next = { text: "", stopReason: "end_turn" };
/** Served before `next`, one per call. */
let queue: (string | Error)[] = [];

function reply(text: string, stopReason = "end_turn") {
  next = { text, stopReason };
}

before(async () => {
  // Installed once: the SDK client keeps the fetch it was built with.
  globalThis.fetch = (async (url: unknown, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
    const queued = queue.shift();
    if (queued instanceof Error) {
      return Response.json(
        { type: "error", error: { type: "invalid_request_error", message: queued.message } },
        { status: 400 }
      );
    }
    return Response.json({
      id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5",
      content: [{ type: "thinking", thinking: "", signature: "" }, { type: "text", text: queued ?? next.text }],
      stop_reason: next.stopReason, stop_sequence: null,
      usage: { input_tokens: 1000, output_tokens: 200 },
    });
  }) as typeof fetch;
  process.env.AI_PROVIDER = "claude";
  process.env.ANTHROPIC_API_KEY = "test";
  delete process.env.CLAUDE_MODEL;
  process.env.DB_PATH = path.join(dir, "db.sqlite");
  grok = await import("../lib/grok");
});
afterEach(() => { calls = []; queue = []; });
after(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(dir, { recursive: true, force: true });
});

const ask = (content: string) =>
  grok.chat([{ role: "system", content: "SYSTEM" }, { role: "user", content }], { maxTokens: 200, temperature: 0.3 });

it("answers through Claude, prices the call and caches it", async () => {
  reply("답변");
  const first = await ask("q1");
  assert.equal(first.content, "답변");
  assert.ok(Math.abs(first.costUsd - 0.0002) < 1e-12);
  assert.match(calls[0].url, /api\.anthropic\.com\/v1\/messages/);
  assert.equal(calls[0].body.model, "claude-haiku-5-5");
  assert.equal(calls[0].body.system, "SYSTEM");
  assert.equal("temperature" in calls[0].body, false);
  assert.ok((calls[0].body.max_tokens as number) > 200);
  assert.equal((await ask("q1")).cacheHit, true);
  assert.equal(calls.length, 1);
});

it("does not cache a cut-off or refused answer", async () => {
  for (const reason of ["max_tokens", "refusal"]) {
    reply("partial", reason);
    await assert.rejects(ask("q2"), new RegExp(reason));
  }
  reply("complete");
  assert.equal((await ask("q2")).cacheHit, false);
});

it("uses the higher Haiku price only above 100K input tokens", () => {
  assert.ok(Math.abs(grok.claudeCostUsd("claude-haiku-5-5", 100_000, 0) - 0.01) < 1e-12);
  assert.ok(Math.abs(grok.claudeCostUsd("claude-haiku-5-5", 200_000, 0) - 0.1) < 1e-12);
});

const card = (point: string) => JSON.stringify({ oneLine: "요약", points: [point, "둘"] });
const askCard = (content: string) =>
  grok.chat([{ role: "system", content: "SYSTEM" }, { role: "user", content }], {
    lengthCheck: jsonLengthCheck({ oneLine: 80, points: 10 }),
  });

it("asks once for a shorter answer, bills both calls and caches the result", async () => {
  queue = [card("가".repeat(11)), card("짧게")];
  const result = await askCard("long");
  assert.equal(result.content, card("짧게"));
  assert.ok(Math.abs(result.costUsd - 0.0004) < 1e-12);
  assert.equal(calls.length, 2);
  assert.match(String(calls[0].body.system), /^SYSTEM\n\n.*한도/);
  const sent = calls[1].body.messages as { role: string; content: string }[];
  assert.deepEqual(sent.map((m) => m.role), ["user", "assistant", "user"]);
  assert.match(sent[2].content, /points\[0\]: 11자 → 10자 이하/);
  const cached = await askCard("long");
  assert.equal(cached.cacheHit, true);
  assert.equal(cached.content, card("짧게"));
  assert.equal(calls.length, 2);
});

it("does not ask again when the first answer fits", async () => {
  queue = [card("가".repeat(10))];
  await askCard("fits");
  assert.equal(calls.length, 1);
});

it("keeps the first answer when the rewrite is no better, malformed or fails", async () => {
  const first = card("가".repeat(11));
  const rewrites = [card("나".repeat(12)), "not json", '{"oneLine":"요약"}', new Error("boom")];
  for (const [i, rewrite] of rewrites.entries()) {
    queue = [first, rewrite];
    assert.equal((await askCard(`keep${i}`)).content, first);
    assert.equal(queue.length, 0);
  }
});

it("flags long answers and source paths, but not ordinary slashes", () => {
  const check = answerCheck(300);
  assert.deepEqual(check("가".repeat(300)), []);
  assert.equal(check("가".repeat(301)).length, 1);
  assert.equal(check("답변.\n출처: /topic/btc-etf").length, 1);
  assert.deepEqual(check("BTC/USD, 매수/매도"), []);
});

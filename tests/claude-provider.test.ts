import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, it } from "node:test";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alpha-claude-"));
const realFetch = globalThis.fetch;
let grok: typeof import("../lib/grok");
let calls: { url: string; body: Record<string, unknown> }[] = [];

let next = { text: "", stopReason: "end_turn" };

function reply(text: string, stopReason = "end_turn") {
  next = { text, stopReason };
}

before(async () => {
  // Installed once: the SDK client keeps the fetch it was built with.
  globalThis.fetch = (async (url: unknown, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return Response.json({
      id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5",
      content: [{ type: "thinking", thinking: "", signature: "" }, { type: "text", text: next.text }],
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
afterEach(() => { calls = []; });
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

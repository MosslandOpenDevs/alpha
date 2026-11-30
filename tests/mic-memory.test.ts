import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { cacheMicFile, forEachMicRow } from "../lib/mic-files";

it("streams complete rows and refreshes only when the source changes", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alpha-canonical-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "entities.json");
  const rows = [{ id: "a", label: "가봐😀".repeat(20_000), nested: [1, 2] }, { id: "b" }];
  fs.writeFileSync(file, JSON.stringify({ items: rows, futureField: { text: "unicode\n" } }));
  let reads = 0;
  const load = cacheMicFile(file, (input) => {
    const data: Record<string, unknown>[] = [];
    reads++;
    forEachMicRow(input, "items", (row) => data.push(row));
    return data;
  }, () => []);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const first = load();
  assert.deepEqual(first, rows);
  now += 6 * 60_000;
  assert.equal(load(), first);
  assert.equal(reads, 1);

  now += 6 * 60_000;
  fs.writeFileSync(file, '{"items":[{"id":"partial"},');
  assert.equal(load(), first);
  fs.writeFileSync(file + ".next", '{"items":[{"id":"new"}]}');
  fs.renameSync(file + ".next", file);
  now += 6_000;
  assert.deepEqual(load(), [{ id: "new" }]);
  fs.unlinkSync(file);
  now += 6 * 60_000;
  assert.deepEqual(load(), []);
});

it("evicts video records and preserves ranking, counts and legacy channel lookup", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alpha-videos-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.MIC_DATA_PATH = dir;
  process.env.SIGNALMAP_ROOT = dir;
  const mic = await import("../lib/mic");
  const creators = await import("../lib/creators");
  function video(id: string, date = "", title = id) {
    fs.writeFileSync(path.join(dir, `yt-${id}.json`), JSON.stringify({
      source: { videoId: id, url: "" }, meta: { title, channel_id: "ch", published_at: date },
      analysis: { claims: ["same content"] }, embedding: [0.4], canonical_entity_ids: ["one", "two"],
    }));
  }
  video("a", "2026-01-01", "before");
  const original = mic.getVideo("a")!;
  assert.ok(!("embedding" in original));
  video("a", "2026-01-01", "after");
  assert.equal(mic.getVideo("a"), original);
  for (let i = 0; i < 513; i++) {
    const id = `v${i}`;
    video(id);
    mic.getVideo(id);
    fs.unlinkSync(path.join(dir, `yt-${id}.json`));
  }
  assert.equal(mic.getVideo("a")!.meta.title, "after");
  video("b", "2026-02-01");
  fs.writeFileSync(path.join(dir, "canonical-entities.json"), JSON.stringify({ items: [
    { id: "one", videoIds: ["missing", "a", "b"] }, { id: "two", videoIds: [] },
  ] }));
  fs.writeFileSync(path.join(dir, "_signalmap.json"), JSON.stringify({ videos: [
    { videoId: "a", channelId: "ch" }, { videoId: "deleted", channelId: "other" },
  ] }));
  assert.deepEqual(mic.getVideosForEntity("one", 1).map((v) => v.source.videoId), ["b"]);
  assert.deepEqual(mic.getCoMentionedEntities("one").map((x) => [x.entity.id, x.count]), [["two", 2]]);
  assert.deepEqual(creators.getVideosByChannel("ch").map((v) => v.source.videoId), ["b", "a"]);
  assert.deepEqual(creators.getVideosByChannel("other"), []);
});

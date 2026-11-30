import fs from "node:fs";
import { JSONParser } from "@streamparser/json";

/** SignalMap writes large UTF-8 objects with an array under "items" or
 * "videos". Retain only the current row while the caller takes its fields. */
export function forEachMicRow(
  file: string,
  array: "items" | "videos",
  visit: (row: Record<string, unknown>) => void
): void {
  const parser = new JSONParser({ paths: [`$.${array}.*`], keepStack: false });
  parser.onValue = ({ value }) => {
    if (value && typeof value === "object" && !Array.isArray(value)) visit(value);
  };
  const fd = fs.openSync(file, "r");
  const chunk = Buffer.allocUnsafe(64 * 1024);
  try {
    let n: number;
    while ((n = fs.readSync(fd, chunk)) > 0) parser.write(chunk.subarray(0, n));
    if (!parser.isEnded) parser.end();
  } finally {
    fs.closeSync(fd);
  }
}

/** TTL controls stat frequency; a healthy, unchanged file is never reparsed. */
export function cacheMicFile<T>(file: string, read: (file: string) => T, empty: () => T) {
  let cached: { value: T; version: string } | undefined;
  let checkAfter = 0;
  let lastError: unknown;
  return (): T => {
    const now = Date.now();
    if (now < checkAfter) {
      if (cached) return cached.value;
      throw lastError;
    }
    const st = fs.statSync(file, { throwIfNoEntry: false });
    const version = st ? `${st.ino}/${st.size}/${st.mtimeMs}/${st.ctimeMs}` : "";
    if (!cached || version !== cached.version) {
      // Commit only complete parses. An upstream rewrite can be in flight.
      try {
        cached = { value: st ? read(file) : empty(), version };
      } catch (error) {
        lastError = error;
        checkAfter = now + 5_000;
        if (!cached) throw error;
        return cached.value;
      }
    }
    checkAfter = now + 5 * 60_000;
    return cached.value;
  };
}

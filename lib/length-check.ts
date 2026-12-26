/**
 * Length limits the prompts state (≤40자, ≤300자 …), as checks chat() can run.
 *
 * Claude overshoots Korean character limits that Grok mostly kept, and nothing
 * downstream trims them. chat() uses these to ask once for a shorter answer.
 * A check returns one line per problem, written for the model to read, and
 * throws when the content is malformed.
 */

/** Characters as the reader sees them, spaces included. */
export const charCount = (text: string) => [...text.trim()].length;

export type LengthCheck = (content: string) => string[];

/**
 * Checks string (or string-array) fields of a JSON answer. Quotes are never
 * listed by callers: they are verbatim, so shortening one would falsify it.
 * Throws when the content is not JSON or lacks a listed field.
 */
export function jsonLengthCheck(limits: Record<string, number>): LengthCheck {
  return (content) => {
    const value = JSON.parse(content.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
    return Object.entries(limits).flatMap(([field, max]) => {
      const raw: unknown = value[field];
      const items: unknown[] = Array.isArray(raw) ? raw : [raw];
      return items.flatMap((item, i) => {
        if (typeof item !== "string") throw new Error(`${field} is not text`);
        if (charCount(item) <= max) return [];
        const name = Array.isArray(raw) ? `${field}[${i}]` : field;
        return [`${name}: ${charCount(item)}자 → ${max}자 이하`];
      });
    });
  };
}

/** /api/ask answers: plain text, with citations rendered separately. */
export function answerCheck(max: number): LengthCheck {
  return (content) => [
    ...(charCount(content) > max ? [`답변: ${charCount(content)}자 → ${max}자 이하`] : []),
    ...(/(^|[\s(])\/(topic|entity|event|asset|creator)\//.test(content)
      ? ["답변에 /topic/… 같은 경로와 출처 줄을 쓰지 않는다 (출처는 화면에 따로 표시됨)"]
      : []),
  ];
}

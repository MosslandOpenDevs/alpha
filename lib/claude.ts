/**
 * Claude Messages API transport for lib/grok.ts.
 *
 * Only the network call lives here. Caching, validation and spend accounting
 * stay in chat(), so switching AI_PROVIDER changes who answers and nothing else.
 */

import Anthropic from "@anthropic-ai/sdk";
import type { ChatMessage, ChatResult } from "./grok";

/**
 * Thinking is on by default and counts toward max_tokens, but callers size
 * maxTokens for the visible answer (as low as 200). Without headroom a short
 * answer can be used up by thinking and come back empty.
 */
const THINKING_HEADROOM_TOKENS = 4_000;

let client: Anthropic | undefined;

export async function claudeCompletion(
  model: string,
  messages: ChatMessage[],
  maxTokens: number
): Promise<{ content: string; usage: NonNullable<ChatResult["usage"]> }> {
  client ??= new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const system = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");

  // No temperature: current Claude models reject non-default sampling values.
  const response = await client.messages.create({
    model,
    max_tokens: maxTokens + THINKING_HEADROOM_TOKENS,
    ...(system ? { system } : {}),
    messages: messages.flatMap((m) =>
      m.role === "system" ? [] : [{ role: m.role, content: m.content }]
    ),
    output_config: { effort: "low" },
  });

  // A refusal or a cut-off answer must not reach the shared response cache.
  if (response.stop_reason !== "end_turn") {
    throw new Error(`Claude API stopped early: ${response.stop_reason}`);
  }
  const content = response.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("");
  if (!content.trim()) throw new Error("Claude API returned no text");

  const { input_tokens, output_tokens } = response.usage;
  return {
    content,
    usage: {
      prompt_tokens: input_tokens,
      completion_tokens: output_tokens,
      total_tokens: input_tokens + output_tokens,
    },
  };
}

// Read answers, reasoning and searches out of SubQ replies (SPEC §5.3).
// These work on plain objects, so they accept both the toolkit's results and raw openai ones.

import { stripReasoningTrace } from "./reasoning";

type AnyRecord = Record<string, unknown>;

const isRecord = (v: unknown): v is AnyRecord => typeof v === "object" && v !== null;

function outputItems(response: unknown): AnyRecord[] {
  if (!isRecord(response) || !Array.isArray(response.output)) return [];
  return response.output.filter(isRecord);
}

function chatMessage(completion: unknown): AnyRecord | undefined {
  if (!isRecord(completion) || !Array.isArray(completion.choices)) return undefined;
  const first = completion.choices[0];
  return isRecord(first) && isRecord(first.message) ? first.message : undefined;
}

function textOfParts(content: unknown, partType: string): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p): p is AnyRecord => isRecord(p) && p.type === partType && typeof p.text === "string")
    .map((p) => p.text as string)
    .join("");
}

/**
 * The answer text of a reply.
 *
 * - Responses: the text of the **last** `message` item, preferring one with
 *   `phase: "final_answer"`. It never uses the joined `output_text`, because that glues a
 *   preamble ("Let me look that up.") onto the answer when tools run.
 * - Chat Completions: `choices[0].message.content`.
 */
export function finalText(response: unknown): string {
  const msg = chatMessage(response);
  if (msg) return typeof msg.content === "string" ? msg.content : textOfParts(msg.content, "text");

  const messages = outputItems(response).filter((item) => item.type === "message");
  if (messages.length === 0) return "";
  const finals = messages.filter((m) => m.phase === "final_answer");
  const chosen = (finals.length > 0 ? finals[finals.length - 1] : messages[messages.length - 1])!;
  return textOfParts(chosen.content, "output_text");
}

/**
 * Readable reasoning from a Responses reply or a Chat completion. Encrypted `rt…` traces
 * (SPEC §5.7) are left out. Returns "" when there is none.
 */
export function reasoningText(responseOrCompletion: unknown): string {
  const msg = chatMessage(responseOrCompletion);
  if (msg) return stripReasoningTrace(typeof msg.reasoning === "string" ? msg.reasoning : "");

  const parts: string[] = [];
  for (const item of outputItems(responseOrCompletion)) {
    if (item.type !== "reasoning") continue;
    const text = textOfParts(item.content, "reasoning_text") || textOfParts(item.summary, "summary_text");
    const readable = stripReasoningTrace(text);
    if (readable) parts.push(readable);
  }
  return parts.join("\n\n");
}

/** Every query from the reply's `web_search_call` items, in the order they ran. */
export function webSearchQueries(response: unknown): string[] {
  const out: string[] = [];
  for (const item of outputItems(response)) {
    if (item.type !== "web_search_call" || !isRecord(item.action)) continue;
    const action = item.action;
    if (Array.isArray(action.queries)) {
      for (const q of action.queries) if (typeof q === "string") out.push(q);
    } else if (typeof action.query === "string") {
      out.push(action.query);
    }
  }
  return out;
}

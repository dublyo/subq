// Encrypted reasoning trace handling (SPEC §5.7).
//
// SubQ sometimes returns reasoning as an opaque token such as `rt1.2.QUJD…` instead of
// readable text, and when streaming that token can be split across deltas. The docs don't
// mention it. By default the raw value stays on the message, but everything that shows
// reasoning to a person (reasoningText, ask, the stream helpers) leaves it out, and the
// stream filter buffers a possible token so half of one never reaches the user.

/** A whole encrypted trace, e.g. `rt1.2.QUJDRA==`. */
export const REASONING_TRACE_RE = /^rt\d+\.\d+\.[A-Za-z0-9+/=]+$/;

/** A trace embedded in longer text. Requires a longer body to avoid eating ordinary words. */
const EMBEDDED_TRACE_RE = /(^|\s)(rt\d+\.\d+\.[A-Za-z0-9+/=]{16,})(?=\s|$)/g;

/** Text that could still grow into a trace: "r", "rt", "rt1", "rt1.", "rt1.2", "rt1.2.", "rt1.2.AB…". */
const TRACE_PREFIX_RE = /^r(?:t(?:\d+(?:\.(?:\d+(?:\.[A-Za-z0-9+/=]*)?)?)?)?)?$/;

/** A trace candidate that is followed by more text, i.e. finished. */
const COMPLETE_TRACE_RE = /^rt\d+\.\d+\.[A-Za-z0-9+/=]+$/;

/** True when `text` (trimmed) is exactly one encrypted trace. */
export function isReasoningTrace(text: unknown): boolean {
  return typeof text === "string" && REASONING_TRACE_RE.test(text.trim());
}

/** Remove encrypted traces from reasoning text, leaving only what a person can read. */
export function stripReasoningTrace(text: string | null | undefined): string {
  if (!text) return "";
  if (isReasoningTrace(text)) return "";
  return text.replace(EMBEDDED_TRACE_RE, "$1").replace(/[ \t]+\n/g, "\n");
}

/** Pull the encrypted traces out of reasoning text (empty when there are none). */
export function extractReasoningTraces(text: string | null | undefined): string[] {
  if (!text) return [];
  if (isReasoningTrace(text)) return [text.trim()];
  const out: string[] = [];
  for (const m of text.matchAll(EMBEDDED_TRACE_RE)) if (m[2]) out.push(m[2]);
  return out;
}

const isSpace = (ch: string | undefined): boolean => ch !== undefined && /\s/.test(ch);

/**
 * Streaming filter for reasoning deltas. Feed every delta to `push()` and show what it
 * returns; call `flush()` when the stream ends. Encrypted traces are held back and
 * collected in `traces`, even when split across many deltas.
 */
export class ReasoningTraceFilter {
  /** Encrypted traces seen so far, in order. */
  readonly traces: string[] = [];
  /** Readable reasoning emitted so far. */
  text = "";
  private pending = "";
  /** True when the next character starts a new word (start of stream or after whitespace). */
  private atBoundary = true;

  /** Add a delta; returns the part that is safe to show now (may be ""). */
  push(delta: string | null | undefined): string {
    if (!delta) return "";
    this.pending += delta;
    return this.drain(false);
  }

  /** End of stream: returns any held-back text that turned out not to be a trace. */
  flush(): string {
    return this.drain(true);
  }

  private drain(final: boolean): string {
    let out = "";
    let i = 0;
    const s = this.pending;
    // Walk word by word. A word that starts at a boundary and looks like a trace (or the
    // start of one) is held back until we know how it ends.
    while (i < s.length) {
      const ch = s[i]!;
      if (isSpace(ch)) {
        out += ch;
        this.atBoundary = true;
        i++;
        continue;
      }
      // Find the end of this word.
      let j = i;
      while (j < s.length && !isSpace(s[j])) j++;
      const word = s.slice(i, j);
      const wordEnded = j < s.length || final;
      if (this.atBoundary && TRACE_PREFIX_RE.test(word)) {
        if (!wordEnded) {
          // Could still become a trace: keep it (and everything after it) pending.
          break;
        }
        if (COMPLETE_TRACE_RE.test(word)) {
          this.traces.push(word);
          // Drop the trace and one following whitespace so no blank gap is left behind.
          i = j < s.length && isSpace(s[j]) && out.length === 0 ? j + 1 : j;
          this.atBoundary = true;
          continue;
        }
      }
      if (!wordEnded && !this.atBoundary) {
        // A word in the middle of other text can't be a trace; emit it as it comes.
        out += word;
        i = j;
        continue;
      }
      out += word;
      this.atBoundary = false;
      i = j;
    }
    this.pending = s.slice(i);
    this.text += out;
    return out;
  }
}

/**
 * For `replayReasoningTrace: true`: copy an encrypted trace on earlier assistant messages
 * into `reasoning_content`, which is what `@ai-sdk/subquadratic` sends back. Messages are
 * copied, never mutated. Readable `reasoning` text is left untouched. Off by default: the
 * live test (2026-12-05) showed SubQ accepts the replay (200) but gave no memory benefit.
 */
export function applyReasoningReplay<T>(messages: T[]): T[] {
  return messages.map((m) => {
    if (!m || typeof m !== "object") return m;
    const msg = m as Record<string, unknown>;
    if (msg.role !== "assistant" || typeof msg.reasoning_content === "string") return m;
    const traces = extractReasoningTraces(typeof msg.reasoning === "string" ? msg.reasoning : undefined);
    if (traces.length === 0) return m;
    const { reasoning: _dropped, ...rest } = msg;
    return { ...rest, reasoning_content: traces.join(" ") } as T;
  });
}

// Shared guard plumbing and content-part helpers (SPEC §6).
// MUST NOT import "openai"; edge-safe (no node:*, no Buffer).

import { SubqGuardError, SubqPayloadTooLargeError, type SubqEndpoint } from "../errors";
import { estimateTokens } from "../cost";
import type { GuardContext, SubqWarning } from "../types";
import { downloadHttps, DownloadError } from "../util/download";
import { base64DecodedLength, base64ToBytes, parseDataUri, sniffDocumentType, sniffImageType } from "../util/base64";

const MiB = 1024 * 1024;

/** Chat: inline data may push the whole request to at most 25 MiB, base64 included (doc L1494). */
export const CHAT_INLINE_BODY_LIMIT = 25 * MiB;
/** Files API limits (SPEC §4.3): 50 MiB per file, 10 MiB per image. */
export const UPLOAD_FILE_LIMIT = 50 * MiB;
export const UPLOAD_IMAGE_LIMIT = 10 * MiB;
/** Remote image download rules (SPEC §6.1 `remote_image_url`). */
export const REMOTE_IMAGE_LIMIT = 20 * MiB;
export const REMOTE_IMAGE_TIMEOUT_MS = 10_000;
/** Below this, reasoning may eat the whole output budget (SPEC §4.3). */
export const LOW_MAX_TOKENS = 16_000;

export type Json = Record<string, unknown>;

export function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// ---------------------------------------------------------------------------
// Guard runner: one place that decides "warn" vs "throw".
// ---------------------------------------------------------------------------

/**
 * Wraps the GuardContext with the three things a guard can do:
 * - `fix`: a problem the guard can repair. Strict mode throws SubqGuardError; fix mode warns
 *   (once per code per client, the warner dedups) and the caller applies the fix.
 * - `note`: warn-only rows (`low_max_tokens`, `inline_document_retained`); never throws.
 * - `fail`: rows that always throw, in both modes.
 */
export class Guard {
  constructor(
    readonly ctx: GuardContext,
    readonly endpoint: SubqEndpoint,
  ) {}

  get strict(): boolean {
    return this.ctx.strict;
  }

  fix(w: SubqWarning): void {
    if (this.ctx.strict) {
      throw new SubqGuardError(`${w.code}: ${w.message} (strict mode: the toolkit would have fixed this; fix it in your request or turn strict off)`, {
        code: w.code,
        param: w.param,
        endpoint: this.endpoint,
        raw: { from: w.from, to: w.to },
      });
    }
    this.ctx.warn(w);
  }

  note(w: SubqWarning): void {
    this.ctx.warn(w);
  }

  fail(code: string, message: string, param?: string, cause?: unknown): never {
    throw new SubqGuardError(`${code}: ${message}`, { code, param, endpoint: this.endpoint, cause });
  }

  tooLarge(code: string, message: string, param?: string): never {
    throw new SubqPayloadTooLargeError(`${code}: ${message}`, { code, param, endpoint: this.endpoint });
  }
}

// ---------------------------------------------------------------------------
// Inline data helpers
// ---------------------------------------------------------------------------

/** Inline base64 as found in a part: raw base64 or a `data:...;base64,` URI. */
export interface InlineData {
  base64: string;
  /** Media type from a data URI, if any. */
  declaredType?: string;
  /** Decoded size, computed without decoding. */
  size: number;
}

/** Read `file_data` / `image_url` style strings. Returns undefined for http(s) URLs and other non-inline values. */
export function readInline(value: string): InlineData | undefined {
  if (value.startsWith("data:")) {
    const parsed = parseDataUri(value);
    if (!parsed) return undefined;
    return { base64: parsed.base64, declaredType: parsed.mediaType, size: base64DecodedLength(parsed.base64) };
  }
  if (isHttpUrl(value)) return undefined;
  return { base64: value, size: base64DecodedLength(value) };
}

export function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

/** Decode only the first bytes (enough for magic-byte sniffing) without decoding the whole payload. */
export function headBytes(base64: string): Uint8Array {
  const head = base64.replace(/\s+/g, "").slice(0, 64);
  try {
    return base64ToBytes(head.slice(0, head.length - (head.length % 4)));
  } catch {
    return new Uint8Array();
  }
}

/** Decode the full payload; throws a guard error naming the param when it isn't base64. */
export function decodeInline(guard: Guard, data: InlineData, code: string, param: string): Uint8Array {
  try {
    return base64ToBytes(data.base64);
  } catch (err) {
    return guard.fail(code, "the inline data is not valid base64.", param, err);
  }
}

/** PDF or Word, from magic bytes, filename, declared mime type or data-URI type. */
export function isPdfOrWord(head: Uint8Array, filename?: string, declaredType?: string): string | undefined {
  const sniffed = sniffDocumentType(head, filename);
  if (sniffed) return sniffed;
  const t = declaredType?.toLowerCase() ?? "";
  if (t === "application/pdf" || t === "application/msword" || t.includes("wordprocessingml")) return t;
  return undefined;
}

export function extensionFor(mime: string | undefined): string {
  switch (mime) {
    case "image/png":
      return ".png";
    case "image/jpeg":
      return ".jpg";
    case "image/webp":
      return ".webp";
    case "application/pdf":
      return ".pdf";
    case "application/msword":
      return ".doc";
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
      return ".docx";
    default:
      return "";
  }
}

/** Byte length of a string as UTF-8, cheap when the string is clearly small or large. */
export function utf8Length(s: string, limit: number): number {
  // Every UTF-16 unit encodes to at most 3 bytes, and at least 1.
  if (s.length * 3 <= limit) return s.length;
  if (s.length > limit) return s.length;
  return new TextEncoder().encode(s).length;
}

// ---------------------------------------------------------------------------
// Remote image download (only with fetchRemoteImages)
// ---------------------------------------------------------------------------

export interface DownloadedImage {
  bytes: Uint8Array;
  mediaType: string;
}

/**
 * Download an image for inlining or uploading: https only (every redirect hop is re-checked),
 * 10 s timeout (combined with ctx.signal), at most 20 MiB, and an `image/*` content type. Uses
 * ctx.baseFetch, never the SubQ transport, so no API key is sent to the image host.
 */
export async function downloadRemoteImage(
  guard: Guard,
  url: string,
  param: string,
  opts: { timeoutMs?: number; code?: string } = {},
): Promise<DownloadedImage> {
  const code = opts.code ?? "remote_image_url";
  try {
    const got = await downloadHttps(url, {
      baseFetch: guard.ctx.baseFetch,
      timeoutMs: opts.timeoutMs ?? REMOTE_IMAGE_TIMEOUT_MS,
      maxBytes: REMOTE_IMAGE_LIMIT,
      ...(guard.ctx.signal ? { signal: guard.ctx.signal } : {}),
      acceptContentType: (ct) => ct.startsWith("image/"),
    });
    return { bytes: got.bytes, mediaType: sniffImageType(got.bytes) ?? got.contentType };
  } catch (err) {
    if (!(err instanceof DownloadError)) throw err; // the caller's own abort
    if (err.kind === "too_large") guard.tooLarge(code, `${err.message} (the remote image limit is 20 MiB)`, param);
    const hint = err.kind === "not_https" || err.kind === "redirect" ? " Use an https URL or inline the image as a data URI." : "";
    return guard.fail(code, `${err.message}${hint}`, param, err.cause ?? err);
  }
}

// ---------------------------------------------------------------------------
// Token estimate for the limiter (a heuristic; SubQ publishes no tokenizer)
// ---------------------------------------------------------------------------

/** Rough token cost of one inline image (Snap docs: 66 to about 1,600 tokens by resolution). */
const IMAGE_TOKENS = 1_600;

/**
 * characters ÷ 4 over the JSON of the input part, but inline base64 is not counted as text:
 * images count a flat 1,600 tokens and documents one token per 8 decoded bytes.
 */
export function estimateInputTokens(input: unknown): number {
  let binaryTokens = 0;
  const text = JSON.stringify(input, (key, value: unknown) => {
    // Only data URIs and `file_data` hold binary; long plain text is counted as text.
    if (typeof value === "string" && value.length > 1024) {
      if (value.startsWith("data:") || key === "file_data") {
        const inline = readInline(value);
        if (inline) {
          const isImage = inline.declaredType?.startsWith("image/") || /image/i.test(key);
          binaryTokens += isImage ? IMAGE_TOKENS : Math.ceil(inline.size / 8);
          return "";
        }
      }
    }
    return value;
  });
  return estimateTokens(text ?? "") + binaryTokens;
}

// Image handling for the Snap client (SPEC §5.4). MUST NOT import "openai".
//
// The Decisions API takes images only as `{ mediaType, base64 }` with one line of
// base64, no `data:` prefix and no URL. This module accepts friendlier inputs, checks
// the real type from the magic bytes, fixes a wrong declared `mediaType` (or throws in
// strict mode), reads width/height from the header and warns about large images.

import { SubqGuardError, SubqPayloadTooLargeError, SubqValidationError } from "../errors";
import type { WarnFn } from "../types";
import { downloadHttps, DownloadError } from "../util/download";
import { base64ToBytes, bytesToBase64, imageDimensions, parseDataUri, sniffImageType, toBytes } from "../util/base64";
import type { SnapImageMediaType, SnapWireImage, SubqImageInput } from "./types";

/** Above this many pixels the docs advise downscaling (each image costs 66 to ~1,600 input tokens). */
export const LARGE_IMAGE_PIXELS = 1_600_000;

const SNAP_TYPES: readonly SnapImageMediaType[] = ["image/png", "image/jpeg", "image/webp"];

/** Declared types that say nothing about the format, so they're replaced silently. */
const GENERIC_TYPES = new Set(["", "application/octet-stream", "binary/octet-stream"]);

/** A wire image plus what we learned about it locally. */
export interface PreparedImage extends SnapWireImage {
  /** Decoded size in bytes. */
  bytes: number;
  width?: number;
  height?: number;
}

export interface ImageContext {
  strict: boolean;
  validate: boolean;
  warn: WarnFn;
  fetchRemoteImages: boolean;
  /** Plain fetch for downloading https images (never the SubQ transport). */
  baseFetch: typeof fetch;
  /** Per-image download cap when validating (Snap's per-image limit). */
  maxImageBytes: number;
  signal?: AbortSignal;
}

/** Raw material for one image before type checks. */
interface ResolvedImage {
  bytes: Uint8Array;
  /** The mediaType the caller declared (data URI, Blob type, object field or Content-Type). */
  declared?: string;
  /** Clean base64 already in hand, so we don't re-encode it. */
  base64?: string;
}

const invalid = (param: string, message: string) =>
  new SubqValidationError(`${param}: ${message}`, { endpoint: "local", code: "validation_error", param });

/** Lower-case a declared type, drop parameters and map the common `image/jpg` alias. */
function normalizeDeclared(t: string | undefined): string | undefined {
  if (t === undefined) return undefined;
  const base = t.split(";")[0]!.trim().toLowerCase();
  if (GENERIC_TYPES.has(base)) return undefined;
  return base === "image/jpg" || base === "image/pjpeg" ? "image/jpeg" : base;
}

function decodeBase64(param: string, b64: string): { bytes: Uint8Array; base64: string } {
  const clean = b64.replace(/\s+/g, "");
  if (!clean) throw invalid(param, "the base64 data is empty.");
  try {
    return { bytes: base64ToBytes(clean), base64: clean };
  } catch {
    throw invalid(param, "the image is not valid base64.");
  }
}

/** Per-download time limit for Decisions images (the same as the Chat/Responses guards). */
export const IMAGE_DOWNLOAD_TIMEOUT_MS = 10_000;
/** Download cap when validation is off (the guards' remote image limit). */
const UNVALIDATED_DOWNLOAD_LIMIT = 20 * 1024 * 1024;

/**
 * Download one https image: every redirect hop must stay on https, 10 s timeout, an image (or
 * untyped) content type, and the body is read only up to Snap's per-image limit.
 */
async function download(url: string, param: string, ctx: ImageContext): Promise<ResolvedImage> {
  const maxBytes = ctx.validate ? ctx.maxImageBytes : UNVALIDATED_DOWNLOAD_LIMIT;
  try {
    const got = await downloadHttps(url, {
      baseFetch: ctx.baseFetch,
      timeoutMs: IMAGE_DOWNLOAD_TIMEOUT_MS,
      maxBytes,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      headers: { accept: "image/png,image/jpeg,image/webp" },
      // The real type is sniffed from the bytes later, so an untyped body is fine; HTML is not.
      acceptContentType: (ct) => ct.startsWith("image/") || GENERIC_TYPES.has(ct),
    });
    return { bytes: got.bytes, declared: got.contentType || undefined };
  } catch (err) {
    if (!(err instanceof DownloadError)) throw err; // the caller's own abort
    if (err.kind === "too_large") {
      throw new SubqPayloadTooLargeError(`${param}: ${err.message} Snap takes at most ${ctx.maxImageBytes} bytes per image.`, {
        endpoint: "local",
        code: "image_too_large",
        param,
      });
    }
    throw new SubqValidationError(`${param}: could not download ${url}: ${err.message}`, {
      endpoint: "local",
      code: "image_fetch_failed",
      param,
      cause: err,
    });
  }
}

function isBlobLike(v: unknown): v is Blob {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as Blob).arrayBuffer === "function" &&
    typeof (v as Blob).type === "string" &&
    typeof (v as Blob).size === "number"
  );
}

/** Turn any accepted input into bytes plus the declared type. */
async function resolve(input: SubqImageInput, param: string, ctx: ImageContext): Promise<ResolvedImage> {
  if (typeof input === "string") {
    const s = input.trim();
    if (/^data:/i.test(s)) {
      const parsed = parseDataUri(s);
      if (!parsed) throw invalid(param, "a data URI must be base64-encoded (data:image/...;base64,...).");
      return { ...decodeBase64(param, parsed.base64), declared: parsed.mediaType };
    }
    if (/^https:\/\//i.test(s)) {
      if (!ctx.fetchRemoteImages) {
        throw invalid(
          param,
          "the Decisions API doesn't take image URLs. Pass the bytes, or create the client with fetchRemoteImages: true to download https images locally.",
        );
      }
      return download(s, param, ctx);
    }
    if (/^http:\/\//i.test(s)) throw invalid(param, "only https image URLs can be downloaded.");
    throw invalid(param, "a string image must be a data: URI or an https URL. For raw base64, pass { base64, mediaType }.");
  }
  // Duck-typed checks so inputs from another realm (edge VMs, iframes) still work.
  if (ArrayBuffer.isView(input)) return { bytes: new Uint8Array(input.buffer, input.byteOffset, input.byteLength) };
  if (Object.prototype.toString.call(input) === "[object ArrayBuffer]") return { bytes: new Uint8Array(input as ArrayBuffer) };
  if (isBlobLike(input)) return { bytes: await toBytes(input), declared: input.type || undefined };
  if (input && typeof input === "object" && typeof (input as { base64?: unknown }).base64 === "string") {
    const obj = input as { base64: string; mediaType?: string };
    const raw = obj.base64.trim();
    if (/^data:/i.test(raw)) {
      // Strip a data: prefix the caller left in, keeping its type as a fallback declaration.
      const parsed = parseDataUri(raw);
      if (!parsed) throw invalid(param, "the base64 field has a data: prefix that isn't base64-encoded.");
      return { ...decodeBase64(param, parsed.base64), declared: obj.mediaType ?? parsed.mediaType };
    }
    return { ...decodeBase64(param, raw), declared: obj.mediaType };
  }
  throw invalid(param, "unsupported image input. Use a Uint8Array, ArrayBuffer, Blob, { base64, mediaType }, a data: URI or an https URL.");
}

/** Prepare one image: detect its type, fix or reject a wrong declared type, read its size. */
export async function prepareImage(input: SubqImageInput, index: number, ctx: ImageContext): Promise<PreparedImage> {
  const param = `images/${index}`;
  const r = await resolve(input, param, ctx);
  const declared = normalizeDeclared(r.declared);
  const sniffed = sniffImageType(r.bytes);

  let mediaType: SnapImageMediaType;
  if (sniffed) {
    mediaType = sniffed;
    if (declared && declared !== sniffed) {
      const message = `${param}: declared mediaType ${declared} doesn't match the bytes, which are ${sniffed}.`;
      if (ctx.strict) throw new SubqGuardError(message, { endpoint: "local", code: "image_media_type_mismatch", param });
      ctx.warn({ code: "image_media_type_fixed", message: `${message} Sending ${sniffed}.`, param, from: declared, to: sniffed });
    }
  } else if (!ctx.validate && declared && (SNAP_TYPES as readonly string[]).includes(declared)) {
    // Validation is off: trust the caller's declaration and let the API decide.
    mediaType = declared as SnapImageMediaType;
  } else {
    throw invalid(param, "the bytes are not a PNG, JPEG or WebP image (checked from the file signature).");
  }

  const dims = imageDimensions(r.bytes);
  if (dims && dims.width * dims.height > LARGE_IMAGE_PIXELS) {
    const mp = ((dims.width * dims.height) / 1_000_000).toFixed(1);
    ctx.warn({
      code: "image_large",
      message:
        `${param} is ${dims.width}x${dims.height} (${mp} MP). Each image costs 66 to about 1,600 input tokens depending on ` +
        "resolution; the SubQ docs advise downscaling images above about 1.6 megapixels to lower the cost.",
      param,
      level: "info",
    });
  }

  return {
    mediaType,
    base64: r.base64 ?? bytesToBase64(r.bytes),
    bytes: r.bytes.length,
    ...(dims ? { width: dims.width, height: dims.height } : {}),
  };
}

/** Prepare every image in order (downloads run one after another to stay polite). */
export async function prepareImages(inputs: readonly SubqImageInput[], ctx: ImageContext): Promise<PreparedImage[]> {
  const out: PreparedImage[] = [];
  for (let i = 0; i < inputs.length; i++) out.push(await prepareImage(inputs[i]!, i, ctx));
  return out;
}

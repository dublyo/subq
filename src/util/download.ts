// Shared https-only download for remote images (Chat/Responses guards and Decisions).
// MUST NOT import "openai". Edge-safe: no node:*, no Buffer.

/** How many redirects a download may follow. */
export const MAX_DOWNLOAD_REDIRECTS = 5;

export type DownloadFailKind = "not_https" | "redirect" | "http" | "content_type" | "too_large" | "timeout" | "network";

/** Why a download failed. Callers turn it into their own error class. */
export class DownloadError extends Error {
  constructor(
    readonly kind: DownloadFailKind,
    message: string,
    readonly status?: number,
    cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "DownloadError";
  }
}

export interface DownloadOptions {
  /** Plain fetch (never the SubQ transport, so no API key goes to the image host). */
  baseFetch: typeof fetch;
  /** Per-download time limit, combined with `signal`. */
  timeoutMs: number;
  /** Stop reading after this many bytes. */
  maxBytes: number;
  /** The caller's signal; its abort is rethrown as is, never turned into a DownloadError. */
  signal?: AbortSignal;
  headers?: Record<string, string>;
  /** Content types (lower-case, no parameters) the caller accepts. */
  acceptContentType: (contentType: string) => boolean;
}

export interface Downloaded {
  bytes: Uint8Array;
  /** Lower-case, without parameters; "" when the server sent none. */
  contentType: string;
  /** The final URL after redirects. */
  url: URL;
}

/** A signal that fires after `timeoutMs` or when `outer` aborts. */
export function combinedSignal(timeoutMs: number, outer?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!outer) return timeout;
  const anyFn = (AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }).any;
  if (typeof anyFn === "function") return anyFn.call(AbortSignal, [timeout, outer]);
  // Fallback for runtimes without AbortSignal.any.
  const ctrl = new AbortController();
  const forward = (s: AbortSignal) => () => ctrl.abort(s.reason);
  if (outer.aborted) ctrl.abort(outer.reason);
  else {
    outer.addEventListener("abort", forward(outer), { once: true });
    timeout.addEventListener("abort", forward(timeout), { once: true });
  }
  return ctrl.signal;
}

const where = (u: URL) => `${u.host}${u.pathname}`;

/**
 * Fetch with redirects followed by hand, so every hop is checked: https only, at most
 * MAX_DOWNLOAD_REDIRECTS hops. (With `redirect: "follow"`, Node's fetch would follow an https
 * URL to plain http, including to internal hosts.)
 */
async function fetchHttpsOnly(baseFetch: typeof fetch, start: URL, init: RequestInit): Promise<{ res: Response; url: URL }> {
  let url = start;
  for (let hop = 0; ; hop++) {
    const res = await baseFetch(url.toString(), { ...init, redirect: "manual" });
    if (res.type === "opaqueredirect") {
      // Browsers hide the Location of a manual redirect. They also block https-to-http
      // (mixed content), so letting the browser follow is safe there; check the end anyway.
      const followed = await baseFetch(url.toString(), { ...init, redirect: "follow" });
      const final = followed.url ? new URL(followed.url) : url;
      if (final.protocol !== "https:") {
        await followed.body?.cancel().catch(() => undefined);
        throw new DownloadError("redirect", `${where(url)} redirected to ${final.protocol}//${final.host}; only https is allowed.`);
      }
      return { res: followed, url: final };
    }
    const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!location) return { res, url };
    await res.body?.cancel().catch(() => undefined);
    if (hop >= MAX_DOWNLOAD_REDIRECTS) {
      throw new DownloadError("redirect", `${where(start)} redirected more than ${MAX_DOWNLOAD_REDIRECTS} times.`);
    }
    let next: URL;
    try {
      next = new URL(location, url);
    } catch (err) {
      throw new DownloadError("redirect", `${where(url)} sent an invalid redirect.`, res.status, err);
    }
    if (next.protocol !== "https:") {
      throw new DownloadError("redirect", `${where(url)} redirected to ${next.protocol}//${next.host}; only https is allowed.`, res.status);
    }
    url = next;
  }
}

/** Read a body into memory, stopping as soon as it passes `limit` bytes. */
export async function readCapped(res: Response, limit: number, label: string): Promise<Uint8Array> {
  const tooLarge = () => new DownloadError("too_large", `${label} is larger than the ${limit}-byte download limit.`);
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > limit) throw tooLarge();
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Download over https only: every redirect hop is re-checked, the whole download has its own
 * time limit, the content type must pass `acceptContentType`, and at most `maxBytes` are read
 * (checked against Content-Length first, then while reading).
 */
export async function downloadHttps(rawUrl: string, o: DownloadOptions): Promise<Downloaded> {
  let start: URL;
  try {
    start = new URL(rawUrl);
  } catch (err) {
    throw new DownloadError("not_https", `"${rawUrl.slice(0, 100)}" is not a valid URL.`, undefined, err);
  }
  if (start.protocol !== "https:") {
    throw new DownloadError("not_https", `remote images are downloaded over https only; got ${start.protocol}// for ${start.host}.`);
  }
  const outer = o.signal;
  const signal = combinedSignal(o.timeoutMs, outer);
  try {
    const { res, url } = await fetchHttpsOnly(o.baseFetch, start, { signal, ...(o.headers ? { headers: o.headers } : {}) });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new DownloadError("http", `downloading ${where(url)} failed with HTTP ${res.status}.`, res.status);
    }
    const contentType = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!o.acceptContentType(contentType)) {
      await res.body?.cancel().catch(() => undefined);
      throw new DownloadError("content_type", `${where(url)} returned content type "${contentType || "none"}", not an image.`);
    }
    const declared = Number(res.headers.get("content-length") ?? "NaN");
    if (Number.isFinite(declared) && declared > o.maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new DownloadError("too_large", `${where(url)} is ${declared} bytes; the download limit is ${o.maxBytes} bytes.`);
    }
    const bytes = await readCapped(res, o.maxBytes, where(url));
    return { bytes, contentType, url };
  } catch (err) {
    if (err instanceof DownloadError) throw err;
    // The caller aborted: surface their abort, not a download error.
    if (outer?.aborted) throw outer.reason ?? err;
    if (signal.aborted) {
      throw new DownloadError("timeout", `downloading ${where(start)} timed out after ${Math.round(o.timeoutMs / 1000)} s.`, undefined, err);
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new DownloadError("network", `downloading ${where(start)} failed: ${msg}`, undefined, err);
  }
}

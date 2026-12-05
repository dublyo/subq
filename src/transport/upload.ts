// Raw Files API calls used by the auto-upload guards (SPEC §6.2) and
// files.waitUntilProcessed (SPEC §5.1). They go straight through the base
// fetch: no openai client, no guards and no limiter pool.
// MUST NOT import "openai". No node:* imports.

import { SubqError, SubqFileError, SubqPayloadTooLargeError, errorFromResponse } from "../errors";
import type { TransportOptions, UploadRequest } from "../types";
import { sniffImageType } from "../util/base64";
import { abortReason, backoffMs, defaultSleep, isPreSendConnectionError, isRetryableStatus, sanitizeFetchError } from "./retry";

const MiB = 1024 * 1024;
/** SubQ's upload limits (doc "Limits"): 50 MiB per file, 10 MiB per image. */
export const MAX_FILE_BYTES = 50 * MiB;
export const MAX_IMAGE_BYTES = 10 * MiB;
/** Default time to wait for an upload to reach `processed`. */
export const DEFAULT_PROCESSING_TIMEOUT_MS = 180_000;

const POLL_FIRST_MS = 500;
const POLL_MAX_MS = 5_000;

type FileObject = Record<string, unknown>;

function authHeaders(opts: TransportOptions): Headers {
  return new Headers({ authorization: `Bearer ${opts.apiKey}`, accept: "application/json" });
}

function sleeper(opts: TransportOptions): (ms: number, signal?: AbortSignal) => Promise<void> {
  return opts.sleep ?? defaultSleep;
}

/** Read a JSON body; a non-JSON body becomes `{ raw: text }`. */
async function readJson(res: Response): Promise<FileObject> {
  const text = await res.text();
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as FileObject) : { raw: parsed };
  } catch {
    return { raw: text };
  }
}

/** Check SubQ's per-file limits locally so a too-big upload never leaves the machine. */
export function checkUploadSize(file: UploadRequest): void {
  const isImage = (file.mimeType?.startsWith("image/") ?? false) || sniffImageType(file.bytes) !== undefined;
  const limit = isImage ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
  if (file.bytes.byteLength > limit) {
    const mb = (file.bytes.byteLength / MiB).toFixed(1);
    throw new SubqPayloadTooLargeError(
      `${file.filename} is ${mb} MiB; SubQ accepts at most ${limit / MiB} MiB per ${isImage ? "image" : "file"}.`,
      { code: "file_too_large", endpoint: "files", param: "file" },
    );
  }
}

/**
 * Send one request with the transport's retry rules (429/502/503/504/529 and
 * pre-send connection errors), without a limiter pool. Returns the final
 * response; the caller decides what a non-2xx means.
 */
async function sendWithRetry(opts: TransportOptions, url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  const sleep = sleeper(opts);
  const method = (init.method ?? "GET").toUpperCase();
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await opts.baseFetch(url, { ...init, ...(signal ? { signal } : {}) });
    } catch (err) {
      if (signal?.aborted) throw abortReason(signal);
      if (attempt < opts.maxRetries && isPreSendConnectionError(err)) {
        await sleep(backoffMs(attempt, opts.random), signal);
        continue;
      }
      throw sanitizeFetchError(err, opts.apiKey, "files");
    }
    if (attempt < opts.maxRetries && isRetryableStatus(res.status, method, "files")) {
      await res.body?.cancel().catch(() => {});
      await sleep(backoffMs(attempt, opts.random), signal);
      continue;
    }
    return res;
  }
}

async function throwForStatus(res: Response, opts: TransportOptions): Promise<never> {
  const text = await res.text().catch(() => "");
  throw errorFromResponse(res.status, text, {
    endpoint: "files",
    apiKey: opts.apiKey,
    requestId: res.headers.get("x-request-id") ?? undefined,
  });
}

/**
 * Upload one file with a raw multipart `POST {baseURL}/files`
 * (`purpose=assistants`), wait until it is `processed`, and return its id.
 * Throws SubqPayloadTooLargeError locally when the file is over SubQ's limits.
 */
export async function uploadFileRaw(opts: TransportOptions, file: UploadRequest, signal?: AbortSignal): Promise<string> {
  checkUploadSize(file);
  if (signal?.aborted) throw abortReason(signal);

  const form = new FormData();
  form.append("purpose", "assistants");
  // Copy into a fresh ArrayBuffer-backed view so Blob accepts it everywhere.
  const bytes = new Uint8Array(file.bytes.byteLength);
  bytes.set(file.bytes);
  form.append("file", new Blob([bytes], file.mimeType ? { type: file.mimeType } : {}), file.filename);

  const res = await sendWithRetry(opts, `${opts.baseURL}/files`, { method: "POST", headers: authHeaders(opts), body: form }, signal);
  if (!res.ok) await throwForStatus(res, opts);
  const obj = await readJson(res);
  const id = typeof obj.id === "string" ? obj.id : undefined;
  if (!id) {
    throw new SubqError("SubQ's file upload reply had no file id", { endpoint: "files", raw: obj, code: "invalid_response" });
  }
  if (obj.status === "processed") return id;
  await waitUntilProcessedRaw(opts, id, signal ? { signal } : {});
  return id;
}

/**
 * Poll `GET {baseURL}/files/{id}` with backoff until `status` is `processed`.
 *
 * - `error` is not final (SubQ may flip it back to `processed`), so polling
 *   continues until `timeoutMs`.
 * - On timeout it throws SubqFileError carrying the last file object in `raw`.
 * - 429 and gateway errors while polling are transient and polling continues;
 *   other HTTP errors (404, 401 …) are thrown as their SubqError class.
 */
export async function waitUntilProcessedRaw(
  opts: TransportOptions,
  id: string,
  o: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Record<string, unknown>> {
  const timeoutMs = o.timeoutMs ?? DEFAULT_PROCESSING_TIMEOUT_MS;
  const signal = o.signal;
  const sleep = sleeper(opts);
  const started = Date.now();
  let slept = 0; // counted separately so an injected test sleep still advances "time"
  let delay = POLL_FIRST_MS;
  let last: FileObject | undefined;
  const url = `${opts.baseURL}/files/${encodeURIComponent(id)}`;

  for (;;) {
    if (signal?.aborted) throw abortReason(signal);
    let res: Response | undefined;
    try {
      res = await opts.baseFetch(url, { method: "GET", headers: authHeaders(opts), ...(signal ? { signal } : {}) });
    } catch (err) {
      if (signal?.aborted) throw abortReason(signal);
      if (!isPreSendConnectionError(err)) throw sanitizeFetchError(err, opts.apiKey, "files");
      res = undefined; // transient: poll again
    }

    if (res) {
      if (res.ok) {
        last = await readJson(res);
        if (last.status === "processed") return last;
      } else if (isRetryableStatus(res.status, "GET", "files")) {
        await res.body?.cancel().catch(() => {});
      } else {
        await throwForStatus(res, opts);
      }
    }

    const elapsed = Math.max(Date.now() - started, slept);
    if (elapsed >= timeoutMs) {
      const status = typeof last?.status === "string" ? last.status : last ? String(last.status) : "unknown";
      throw new SubqFileError(
        status === "error"
          ? `File ${id} failed text extraction and was still in status "error" after ${timeoutMs} ms. Re-upload it, or try a different format.`
          : `File ${id} was not processed within ${timeoutMs} ms (last status: ${status}).`,
        { code: status === "error" ? "file_processing_error" : "file_processing_timeout", endpoint: "files", raw: last },
      );
    }
    const wait = Math.min(delay, Math.max(0, timeoutMs - elapsed));
    await sleep(wait, signal);
    slept += wait;
    delay = Math.min(Math.round(delay * 1.5), POLL_MAX_MS);
  }
}

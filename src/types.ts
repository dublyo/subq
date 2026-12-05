// Shared contracts between modules. MUST NOT import "openai".
import type { LimitPool } from "./models";

/** A guard fix reported once per code per client (SPEC §6). */
export interface SubqWarning {
  code: string;
  message: string;
  param?: string;
  from?: unknown;
  to?: unknown;
  level?: "warn" | "info";
}

export type WarnFn = (w: SubqWarning) => void;

/** A file the guards want uploaded through the Files API (auto-upload, SPEC §6.2). */
export interface UploadRequest {
  bytes: Uint8Array;
  filename: string;
  mimeType?: string;
}

/** Context handed to guards by the transport. */
export interface GuardContext {
  strict: boolean;
  warn: WarnFn;
  fetchRemoteImages: boolean;
  autoUploadFiles: boolean;
  uploadInlineDocuments: boolean;
  /** Uploads one file via raw multipart POST /files, waits for "processed", returns its file id. */
  upload: (file: UploadRequest, signal?: AbortSignal) => Promise<string>;
  /** Plain fetch for downloading remote images (never the SubQ transport). */
  baseFetch: typeof fetch;
  signal?: AbortSignal;
}

/** What guards learned about a request; used by the limiter and cost code. */
export interface GuardMeta {
  model?: string;
  /** null = this request takes no concurrency slot. */
  pool: LimitPool | null;
  estimatedInputTokens: number;
  maxOutputTokens?: number;
  stream: boolean;
  imagesSent: boolean;
  uploadedFileIds: string[];
}

export interface GuardResult {
  body: Record<string, unknown>;
  meta: GuardMeta;
}

/** Private per-call headers read and removed by subqFetch (SPEC §7.1). */
export const HDR_MAX_RETRIES = "x-subq-max-retries";
export const HDR_STRICT = "x-subq-strict";
export const HDR_SKIP_GUARDS = "x-subq-skip-guards";
export const HDR_POOL = "x-subq-pool";

export interface ConcurrencyOptions {
  savant?: number | false;
  snap?: number | false;
  shared?: number | false;
  /** Max summed estimated input tokens in flight in the savant pool. Default 4_500_000. */
  savantInputBudget?: number | false;
}

/** Everything the transport needs. Built by createSubq / createDecisions. */
export interface TransportOptions {
  apiKey: string;
  baseURL: string;
  baseFetch: typeof fetch;
  strict: boolean;
  warn: WarnFn;
  maxRetries: number;
  concurrency: ConcurrencyOptions;
  streamIdleTimeoutMs: number;
  fetchRemoteImages: boolean;
  autoUploadFiles: boolean;
  uploadInlineDocuments: boolean;
  /** Test hook: replaces setTimeout-based sleeping in retries. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Test hook: jitter source in [0,1). */
  random?: () => number;
}

/**
 * A warning whose `to` lists file IDs the toolkit just uploaded (auto-upload, SPEC §6.2).
 * These are never deduplicated: each call's IDs are the only way to find those files again.
 */
const UPLOAD_CODES = new Set(["inline_file", "inline_image", "inline_document_retained"]);
function reportsUploads(w: SubqWarning): boolean {
  return UPLOAD_CODES.has(w.code) && Array.isArray(w.to) && w.to.length > 0;
}

/**
 * Make a warn function that fires once per code, forwarding to onWarning or console.warn.
 * Exception: warnings that report newly uploaded file IDs fire every time.
 */
export function makeWarner(onWarning?: WarnFn): WarnFn {
  const seen = new Set<string>();
  return (w) => {
    if (seen.has(w.code) && !reportsUploads(w)) return;
    seen.add(w.code);
    if (onWarning) onWarning(w);
    else if (typeof console !== "undefined") console.warn(`[subq-toolkit] ${w.code}: ${w.message}`);
  };
}

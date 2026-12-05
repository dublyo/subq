// subq.files (SPEC §5.1, Files API facts in §4.3).
//
// Uploads go through the openai client (multipart bodies pass the guards untouched and
// take no limiter slot). A new upload reports `status: "uploaded"`; it must reach
// `processed` before a chat or response can use it, so `upload()` waits by default.

import { toFile } from "openai";
import type { ClientCore } from "../client";
import { SubqError, SubqValidationError } from "../errors";
import { checkUploadSize, waitUntilProcessedRaw } from "../transport/upload";
import { sniffDocumentType, sniffImageType, toBytes } from "../util/base64";
import type { SubqCursorPage, SubqFile, SubqFileDeleted, SubqRequestOptions } from "../subq-types";

/** What `files.upload` accepts. A `File` brings its own name; anything else needs `filename`. */
export type FileUploadInput = Blob | Uint8Array | ArrayBuffer;

export interface FileUploadOptions extends SubqRequestOptions {
  /** Required unless the input is a `File`. Word files need a `.doc` or `.docx` name. */
  filename?: string;
  /** Declared MIME type. Default: PNG/JPEG/WebP/PDF/Word sniffed from the bytes, else left for SubQ to detect. */
  mimeType?: string;
  /** Wait until the file is `processed`. Default true. */
  waitUntilProcessed?: boolean;
  /** How long to wait for `processed`. Default 180_000 ms. */
  timeoutMs?: number;
}

export interface FileListParams {
  /** Page size, 1–10000. SubQ's default is 20. */
  limit?: number;
  order?: "asc" | "desc";
  /** Keyset cursor: start after this file id. */
  after?: string;
  purpose?: string;
}

export interface WaitUntilProcessedOptions {
  /** Default 180_000 ms. While the status is `error` it keeps polling, since SubQ may flip it back. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface DeleteAllOptions {
  /** Must be exactly `true`: this deletes every file in the organisation. */
  confirm: true;
  signal?: AbortSignal;
}

export interface DeleteAllResult {
  deleted: string[];
  failed: Array<{ id: string; error: SubqError }>;
}

/** How many deletes run at once in `deleteAll`. */
const DELETE_CONCURRENCY = 4;

function isFileWithName(input: unknown): input is Blob & { name: string } {
  return typeof Blob !== "undefined" && input instanceof Blob && typeof (input as { name?: unknown }).name === "string";
}

export class SubqFiles {
  constructor(private readonly core: ClientCore) {}

  /**
   * Upload one file (`purpose: "assistants"`) and, by default, wait until it is
   * `processed`. Size limits (50 MiB per file, 10 MiB per image) are checked locally first.
   */
  async upload(input: FileUploadInput, opts: FileUploadOptions = {}): Promise<SubqFile> {
    const { core } = this;
    const filename = opts.filename ?? (isFileWithName(input) && input.name ? input.name : undefined);
    if (!filename) {
      throw new SubqValidationError("files.upload needs a filename (pass { filename }) unless the input is a File.", {
        endpoint: "files",
        code: "validation_error",
        param: "filename",
      });
    }
    const bytes = await toBytes(input);
    // Only declare a type we are sure of; SubQ detects the rest from the bytes and name.
    const mimeType = opts.mimeType ?? sniffImageType(bytes) ?? sniffDocumentType(bytes, filename);
    checkUploadSize({ bytes, filename, ...(mimeType ? { mimeType } : {}) });

    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const file = await toFile(copy, filename, mimeType ? { type: mimeType } : undefined);
    const created = (await core.call("files", () =>
      core.openai.files.create({ file, purpose: "assistants" }, core.requestOptions(opts)),
    )) as unknown as SubqFile;

    if (opts.waitUntilProcessed === false || created.status === "processed") return created;
    return this.waitUntilProcessed(created.id, {
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  }

  /**
   * Poll until the file is `processed`, with backoff. On `error` it keeps polling until
   * `timeoutMs` (SubQ may flip it back), then throws SubqFileError with the last status.
   */
  async waitUntilProcessed(id: string, opts: WaitUntilProcessedOptions = {}): Promise<SubqFile> {
    try {
      return (await waitUntilProcessedRaw(this.core.transport.options, id, opts)) as unknown as SubqFile;
    } catch (err) {
      throw this.core.mapError(err, "files");
    }
  }

  /** One page of files, as SubQ returns it. Paginate with `last_id` as the next `after`. */
  async list(params: FileListParams = {}, opts?: SubqRequestOptions): Promise<SubqCursorPage<SubqFile>> {
    const { core } = this;
    const query: Record<string, string | number> = {};
    if (params.limit !== undefined) query.limit = params.limit;
    if (params.order) query.order = params.order;
    if (params.after) query.after = params.after;
    if (params.purpose) query.purpose = params.purpose;
    return core.call("files", () => core.openai.get<SubqCursorPage<SubqFile>>("/files", { ...core.requestOptions(opts), query }));
  }

  /** Every file, page by page (`last_id` → `after`), as an async iterator. */
  async *listAll(params: Omit<FileListParams, "after"> = {}, opts?: SubqRequestOptions): AsyncGenerator<SubqFile, void, undefined> {
    let after: string | undefined;
    for (;;) {
      const page = await this.list({ limit: 100, ...params, ...(after ? { after } : {}) }, opts);
      const data = page.data ?? [];
      yield* data;
      if (!page.has_more || data.length === 0) return;
      const next = page.last_id ?? data[data.length - 1]?.id;
      if (!next || next === after) return; // a cursor that doesn't move would loop forever
      after = next;
    }
  }

  async retrieve(id: string, opts?: SubqRequestOptions): Promise<SubqFile> {
    const { core } = this;
    return (await core.call("files", () => core.openai.files.retrieve(id, core.requestOptions(opts)))) as unknown as SubqFile;
  }

  async delete(id: string, opts?: SubqRequestOptions): Promise<SubqFileDeleted> {
    const { core } = this;
    return (await core.call("files", () => core.openai.files.delete(id, core.requestOptions(opts)))) as unknown as SubqFileDeleted;
  }

  /**
   * Delete every file in the organisation. Refuses unless `{ confirm: true }` is passed.
   * Lists everything first, then deletes a few at a time; failures are collected, not thrown.
   */
  async deleteAll(opts: DeleteAllOptions): Promise<DeleteAllResult> {
    if (!opts || opts.confirm !== true) {
      throw new SubqValidationError("files.deleteAll deletes every file in your SubQ organisation; pass { confirm: true } to do it.", {
        endpoint: "files",
        code: "confirmation_required",
        param: "confirm",
      });
    }
    const signal = opts.signal;
    const ids: string[] = [];
    for await (const f of this.listAll({}, signal ? { signal } : undefined)) ids.push(f.id);

    const result: DeleteAllResult = { deleted: [], failed: [] };
    let next = 0;
    const worker = async () => {
      while (next < ids.length) {
        const id = ids[next++]!;
        if (signal?.aborted) throw this.core.mapError(signal.reason ?? new Error("aborted"), "files");
        try {
          await this.delete(id, signal ? { signal } : undefined);
          result.deleted.push(id);
        } catch (err) {
          result.failed.push({ id, error: this.core.mapError(err, "files") });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(DELETE_CONCURRENCY, ids.length) }, worker));
    return result;
  }
}

// `subq-toolkit/node` entry (SPEC §8): everything from the main entry, plus long-context packing,
// fileFromPath, and a createSubq whose `files.upload` also accepts a file path.
// Node, Bun and Deno only (uses node:fs and node:path through ./pack and ./file).
import { createSubq as createBaseSubq } from "../client";
import { fileFromPath } from "./file";

export * from "../index";
export {
  packContext,
  isSecretName,
  isGlob,
  globToRegExp,
  DEFAULT_PACK_MAX_TOKENS,
  DEFAULT_MAX_FILE_BYTES,
  type PackOptions,
  type PackResult,
  type PackedFile,
  type SkippedPath,
  type PackSkipReason,
} from "./pack";
export { fileFromPath, mimeFromFilename, DEFAULT_MIME, type FileFromPathOptions } from "./file";

type BaseClient = ReturnType<typeof createBaseSubq>;
type BaseFiles = BaseClient["files"];
type BaseUpload = BaseFiles["upload"];
/** What the main client's `files.upload` accepts (Blob, File, Uint8Array, ArrayBuffer). */
type BaseUploadInput = Parameters<BaseUpload>[0];
type BaseUploadOptions = Parameters<BaseUpload>[1];

/** Options for `createSubq` from `subq-toolkit/node`; the same as the main entry's. */
export type NodeSubqOptions = Parameters<typeof createBaseSubq>[0];

/** The main client, with a `files.upload` that also takes a path on disk. */
export type NodeSubqClient = Omit<BaseClient, "files"> & {
  files: Omit<BaseFiles, "upload"> & {
    /**
     * Upload a file and (by default) wait until SubQ has processed it.
     * A string is read from disk with `fileFromPath`, keeping its name (so `.doc`/`.docx` survive)
     * and its MIME type from the extension. Anything else goes to the main client unchanged.
     */
    upload(input: string | BaseUploadInput, opts?: BaseUploadOptions): ReturnType<BaseUpload>;
  };
};

/**
 * Bind functions read from `target` to it, so methods that use private fields or `this` keep
 * working when reached through a Proxy.
 */
function bound(target: object, prop: string | symbol): unknown {
  const value: unknown = Reflect.get(target, prop, target);
  return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
}

/**
 * `createSubq` for Node/Bun/Deno. Same options and client as the main entry, except that
 * `files.upload` also accepts a string path, read with `fileFromPath`. The CLI uses this one.
 */
export function createSubq(...args: Parameters<typeof createBaseSubq>): NodeSubqClient {
  const client = createBaseSubq(...args);
  const files = client.files;
  const baseUpload = files.upload.bind(files) as (input: BaseUploadInput, opts?: BaseUploadOptions) => ReturnType<BaseUpload>;

  const upload = async (input: string | BaseUploadInput, opts?: BaseUploadOptions) => {
    if (typeof input !== "string") return baseUpload(input, opts);
    const file = await fileFromPath(input);
    // The File carries its own name; pass it as `filename` too, unless the caller chose one.
    const merged = { filename: file.name, ...((opts ?? {}) as Record<string, unknown>) };
    return baseUpload(file as unknown as BaseUploadInput, merged as BaseUploadOptions);
  };

  // Wrap with Proxies instead of mutating: the client and its resources may be class instances
  // with private fields or read-only properties.
  const wrappedFiles = new Proxy(files as object, {
    get: (target, prop) => (prop === "upload" ? upload : bound(target, prop)),
  });
  return new Proxy(client as object, {
    get: (target, prop) => (prop === "files" ? wrappedFiles : bound(target, prop)),
  }) as NodeSubqClient;
}

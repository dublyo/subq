// fileFromPath (SPEC §8): read a file from disk into a `File` with its name and MIME type set.
// Node-only module (uses node:fs/promises and node:path).
import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";

/**
 * MIME types by extension. Covers every type the SubQ Files API accepts
 * (plain text, Markdown, CSV/TSV, JSON/JSONL, XML, PDF, Word, PNG/JPEG/WebP).
 * Other text formats (HTML, YAML, source code) are labelled `text/plain`, because SubQ rejects
 * a declared type outside its supported list but detects the content of `text/plain` parts itself.
 */
const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".txt": "text/plain",
  ".text": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".jsonl": "application/jsonl",
  ".ndjson": "application/jsonl",
  ".xml": "application/xml",
  ".html": "text/plain",
  ".htm": "text/plain",
  ".yaml": "text/plain",
  ".yml": "text/plain",
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

/** Extensions of source/config files that are plain text even though they have no registered type. */
const TEXT_EXTS = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rb", ".go", ".rs", ".java",
  ".kt", ".swift", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".php", ".sh", ".zsh", ".bash", ".sql",
  ".css", ".scss", ".vue", ".svelte", ".astro", ".toml", ".ini", ".cfg", ".conf", ".rst", ".tex",
]);

/** Fallback when the extension is unknown: SubQ detects the type from the bytes and filename. */
export const DEFAULT_MIME = "application/octet-stream";

/** MIME type for a file name, from its extension (case-insensitive). */
export function mimeFromFilename(filename: string): string {
  const ext = extname(filename).toLowerCase();
  const known = MIME_BY_EXT[ext];
  if (known) return known;
  if (TEXT_EXTS.has(ext)) return "text/plain";
  return DEFAULT_MIME;
}

export interface FileFromPathOptions {
  /** Override the file name. Defaults to the path's base name, so `.doc`/`.docx` names are kept as is. */
  filename?: string;
  /** Override the detected MIME type. */
  type?: string;
}

/**
 * Read a file into a `File` (a `Blob` with a `name`), ready for `subq.files.upload`.
 * The name is the path's base name, so Word files keep their `.doc`/`.docx` extension,
 * which SubQ needs to detect the format.
 */
export async function fileFromPath(path: string, opts: FileFromPathOptions = {}): Promise<File> {
  const bytes = await readFile(path);
  const filename = opts.filename ?? basename(path);
  const type = opts.type ?? mimeFromFilename(filename);
  return new File([bytes], filename, { type });
}

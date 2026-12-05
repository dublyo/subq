// Responses guards (SPEC §6.2). MUST NOT import "openai".
// Works on the guards' own deep copy of the request body. Parameters SubQ doesn't document
// (store, include, parallel_tool_calls, top_p, truncation, user, background, service_tier,
// prompt_cache_key, reasoning.summary, text.verbosity) pass through untouched for now.

import { sniffImageType } from "../util/base64";
import { guardModel, guardToolChoice } from "./chat";
import {
  decodeInline,
  downloadRemoteImage,
  extensionFor,
  Guard,
  headBytes,
  isHttpUrl,
  isObject,
  isPdfOrWord,
  LOW_MAX_TOKENS,
  readInline,
  UPLOAD_FILE_LIMIT,
  UPLOAD_IMAGE_LIMIT,
  type Json,
} from "./content";
import { guardMetadata } from "./metadata";
import { applyStrictSchema } from "./schema";

/** SubQ's floor for max_output_tokens on Responses. */
export const MIN_OUTPUT_TOKENS = 16;

export interface ResponsesGuardInfo {
  imagesSent: boolean;
  uploadedFileIds: string[];
}

export async function guardResponses(guard: Guard, body: Json): Promise<ResponsesGuardInfo> {
  guardModel(guard, body);
  guardConversationAndPrevious(guard, body);

  guardTemperatureIgnored(guard, body);
  guardEffort(guard, body);
  guardOutputTokens(guard, body);
  guardToolChoice(guard, body);
  guardMetadata(guard, body);
  guardResponsesSchemas(guard, body);

  return guardResponsesContent(guard, body);
}

/** `conversation_and_previous`: SubQ rejects both together. Always throws. */
function guardConversationAndPrevious(guard: Guard, body: Json): void {
  const conv = body.conversation;
  const prev = body.previous_response_id;
  if (conv !== undefined && conv !== null && prev !== undefined && prev !== null) {
    guard.fail(
      "conversation_and_previous",
      "conversation and previous_response_id can't be sent together. Chain with one of them: conversation for a stored thread, or previous_response_id for a one-off chain.",
      "previous_response_id",
    );
  }
}

/** `temperature_ignored`: Responses accepts temperature but ignores it; remove it (info level). */
function guardTemperatureIgnored(guard: Guard, body: Json): void {
  const t = body.temperature;
  if (t === undefined || t === null) return;
  guard.fix({
    code: "temperature_ignored",
    message: "SubQ ignores temperature on the Responses API; removed it.",
    param: "temperature",
    from: t,
    to: undefined,
    level: "info",
  });
  delete body.temperature;
}

/** `effort_none`: reasoning can't be turned off; use "low". */
function guardEffort(guard: Guard, body: Json): void {
  const r = body.reasoning;
  if (!isObject(r)) return;
  if (r.effort === "none" || r.enabled === false) {
    guard.fix({
      code: "effort_none",
      message: 'SubQ Savant always reasons; reasoning.effort "none" (or enabled: false) is rejected, so effort "low" was sent instead.',
      param: "reasoning.effort",
      from: r.effort === "none" ? "none" : { enabled: false },
      to: "low",
    });
    r.effort = "low";
    delete r.enabled;
  }
}

/** `min_output_tokens` (fix to 16) and `low_max_tokens` (warn only). */
function guardOutputTokens(guard: Guard, body: Json): void {
  const mot = body.max_output_tokens;
  if (typeof mot !== "number") return;
  if (mot < MIN_OUTPUT_TOKENS) {
    guard.fix({
      code: "min_output_tokens",
      message: `SubQ requires max_output_tokens of at least ${MIN_OUTPUT_TOKENS}; raised ${mot} to ${MIN_OUTPUT_TOKENS}.`,
      param: "max_output_tokens",
      from: mot,
      to: MIN_OUTPUT_TOKENS,
    });
    body.max_output_tokens = MIN_OUTPUT_TOKENS;
  }
  const now = body.max_output_tokens as number;
  if (now < LOW_MAX_TOKENS) {
    guard.note({
      code: "low_max_tokens",
      message: `max_output_tokens ${now} includes reasoning on SubQ, so the reply may come back empty or cut off. SubQ recommends more than 16,000, or omitting it.`,
      param: "max_output_tokens",
      from: now,
    });
  }
}

/** `strict_schema` on Responses: text.format json_schema and strict function tools (flat shape). */
function guardResponsesSchemas(guard: Guard, body: Json): void {
  const text = body.text;
  if (isObject(text) && isObject(text.format) && text.format.type === "json_schema") {
    applyStrictSchema(guard, text.format, "schema", "text.format.schema");
  }
  if (Array.isArray(body.tools)) {
    body.tools.forEach((tool, i) => {
      if (!isObject(tool) || tool.type !== "function" || tool.strict !== true) return;
      applyStrictSchema(guard, tool, "parameters", `tools[${i}].parameters`);
    });
  }
}

// ---------------------------------------------------------------------------
// Content parts: inline files and images go through the Files API (auto-upload)
// ---------------------------------------------------------------------------

interface PartRef {
  part: Json;
  param: string;
}

function responseParts(body: Json): PartRef[] {
  const out: PartRef[] = [];
  if (!Array.isArray(body.input)) return out;
  body.input.forEach((item, ii) => {
    if (!isObject(item)) return;
    // The docs' main shape is a flat item: `input: [{ type: "input_file", file_data }]`.
    if (item.type === "input_file" || item.type === "input_image") {
      out.push({ part: item, param: `input[${ii}]` });
      return;
    }
    if (!Array.isArray(item.content)) return;
    item.content.forEach((part, pi) => {
      if (isObject(part)) out.push({ part, param: `input[${ii}].content[${pi}]` });
    });
  });
  return out;
}

/** A part that needs uploading: its bytes, what they really are, and where they came from. */
interface Pending {
  ref: PartRef;
  /** The part type as sent. */
  sentType: "input_file" | "input_image";
  filename?: string;
  load: () => Promise<{ bytes: Uint8Array; mimeType?: string }>;
  /** Size if known before loading (inline data). */
  size?: number;
  /** Is it an image, judged from bytes when known. */
  isImage?: boolean;
  remote?: string;
}

async function guardResponsesContent(guard: Guard, body: Json): Promise<ResponsesGuardInfo> {
  const pending: Pending[] = [];

  // Find every inline file / image (or remote image) part.
  for (const ref of responseParts(body)) {
    const { part, param } = ref;
    if (part.type === "input_file" && typeof part.file_data === "string" && part.file_data.length > 0) {
      const inline = readInline(part.file_data);
      if (!inline) {
        guard.fail("inline_file", "input_file.file_data must be base64 or a base64 data URI; SubQ does not take file URLs. Upload the file and send its file_id.", `${param}.file_data`);
      }
      const head = headBytes(inline.base64);
      pending.push({
        ref,
        sentType: "input_file",
        filename: typeof part.filename === "string" ? part.filename : undefined,
        size: inline.size,
        isImage: sniffImageType(head) !== undefined,
        load: async () => ({ bytes: decodeInline(guard, inline, "inline_file", `${param}.file_data`), mimeType: inline.declaredType }),
      });
    } else if (part.type === "input_image" && typeof part.image_url === "string" && part.image_url.length > 0) {
      const url = part.image_url;
      if (isHttpUrl(url)) {
        if (!guard.ctx.fetchRemoteImages) {
          guard.fail(
            "remote_image_url",
            "SubQ takes input_image parts by file_id only, and the toolkit downloads image URLs only with fetchRemoteImages: true. Turn it on, or upload the image with subq.files.upload() and send its file_id.",
            `${param}.image_url`,
          );
        }
        pending.push({
          ref,
          sentType: "input_image",
          remote: url,
          load: async () => {
            const img = await downloadRemoteImage(guard, url, `${param}.image_url`, { code: "inline_image" });
            return { bytes: img.bytes, mimeType: img.mediaType };
          },
        });
      } else {
        const inline = readInline(url);
        if (!inline) {
          guard.fail("inline_image", "input_image.image_url must be a base64 data URI (or an https URL with fetchRemoteImages).", `${param}.image_url`);
        }
        const head = headBytes(inline.base64);
        pending.push({
          ref,
          sentType: "input_image",
          size: inline.size,
          isImage: sniffImageType(head) !== undefined,
          load: async () => ({ bytes: decodeInline(guard, inline, "inline_image", `${param}.image_url`), mimeType: inline.declaredType }),
        });
      }
    }
  }

  const uploaded: Record<"inline_file" | "inline_image", string[]> = { inline_file: [], inline_image: [] };

  for (const p of pending) {
    const { part, param } = p.ref;
    const code = p.sentType === "input_file" ? "inline_file" : "inline_image";

    // `part_type_mismatch` for inline data is known before any upload or download.
    if (p.isImage !== undefined) checkMismatch(guard, p, p.isImage);

    // Auto-upload is a fix: strict mode and autoUploadFiles: false throw instead.
    if (guard.strict || !guard.ctx.autoUploadFiles) {
      guard.fail(
        code,
        `SubQ Responses takes ${p.sentType} parts by file_id only. ${
          guard.strict ? "Strict mode doesn't auto-upload" : "autoUploadFiles is off"
        }: upload it with subq.files.upload() and send { type: "${p.isImage === false ? "input_file" : p.isImage ? "input_image" : p.sentType}", file_id }.`,
        param,
      );
    }

    // Size limits before upload: 50 MiB per file, 10 MiB per image.
    if (p.size !== undefined) checkSize(guard, p.size, p.isImage === true, param);

    const loaded = await p.load();
    const isImage = sniffImageType(loaded.bytes) !== undefined;
    if (p.isImage === undefined) {
      // Remote download: now we know the bytes.
      checkMismatch(guard, p, isImage);
      checkSize(guard, loaded.bytes.byteLength, isImage, param);
    }

    const mimeType = sniffImageType(loaded.bytes) ?? isPdfOrWord(loaded.bytes.subarray(0, 16), p.filename, loaded.mimeType) ?? loaded.mimeType;
    const filename = p.filename ?? `${isImage ? "image" : "file"}${extensionFor(mimeType) || (isImage ? ".png" : "")}`;
    const id = await guard.ctx.upload({ bytes: loaded.bytes, filename, mimeType }, guard.ctx.signal);
    uploaded[code].push(id);

    // Replace the part with a file_id reference of the right type.
    const finalType = isImage ? "input_image" : "input_file";
    const detail = part.detail;
    for (const k of Object.keys(part)) delete part[k];
    part.type = finalType;
    part.file_id = id;
    if (finalType === "input_image" && detail !== undefined) part.detail = detail;
  }

  for (const code of ["inline_file", "inline_image"] as const) {
    const ids = uploaded[code];
    if (ids.length === 0) continue;
    guard.note({
      code,
      message: `SubQ Responses takes ${code === "inline_file" ? "input_file" : "input_image"} parts by file_id only; uploaded the inline data through the Files API and sent ${ids.join(", ")}. Uploaded files are kept until you delete them (subq.files.delete, or subq-toolkit files rm).`,
      param: "input",
      to: ids,
    });
  }

  const imagesSent = responseParts(body).some(({ part }) => part.type === "input_image");
  return { imagesSent, uploadedFileIds: [...uploaded.inline_file, ...uploaded.inline_image] };
}

/** `part_type_mismatch`: an image sent as input_file, or a non-image sent as input_image. */
function checkMismatch(guard: Guard, p: Pending, isImage: boolean): void {
  const should = isImage ? "input_image" : "input_file";
  if (should === p.sentType) return;
  guard.fix({
    code: "part_type_mismatch",
    message: isImage
      ? "an input_file part holds a PNG, JPEG or WebP image, which SubQ rejects (400 unsupported_file_type); sent it as input_image."
      : "an input_image part holds bytes that aren't PNG, JPEG or WebP, which SubQ rejects (400 unsupported_file_type); sent it as input_file.",
    param: p.ref.param,
    from: p.sentType,
    to: should,
  });
}

function checkSize(guard: Guard, size: number, isImage: boolean, param: string): void {
  const limit = isImage ? UPLOAD_IMAGE_LIMIT : UPLOAD_FILE_LIMIT;
  if (size > limit) {
    guard.tooLarge(
      isImage ? "inline_image" : "inline_file",
      `the ${isImage ? "image" : "file"} is ${size} bytes; the Files API allows ${isImage ? "10 MiB per image" : "50 MiB per file"}.`,
      param,
    );
  }
}

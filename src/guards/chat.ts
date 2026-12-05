// Chat Completions guards (SPEC §6.1). MUST NOT import "openai".
// Works on the guards' own deep copy of the request body.

import { isShutdownModel, isSnapModel, MODELS } from "../models";
import { bytesToBase64, sniffDocumentType, sniffImageType } from "../util/base64";
import {
  CHAT_INLINE_BODY_LIMIT,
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
  utf8Length,
  type Json,
} from "./content";
import { guardMetadata } from "./metadata";
import { applyStrictSchema } from "./schema";

/** What the chat guards learned, for GuardMeta. */
export interface ChatGuardInfo {
  imagesSent: boolean;
  uploadedFileIds: string[];
}

// ---------------------------------------------------------------------------
// Model rows (shared with Responses)
// ---------------------------------------------------------------------------

/** `wrong_endpoint_model` and `retired_model`: both always throw. */
export function guardModel(guard: Guard, body: Json): void {
  const model = body.model;
  if (typeof model !== "string") return;
  if (isShutdownModel(model)) {
    const info = MODELS[model];
    guard.fail(
      "retired_model",
      `${model} was shut down${info?.retiredOn ? ` on ${info.retiredOn}` : ""} and now returns an error. Use "subq-savant-1.4" instead.`,
      "model",
    );
  }
  if (isSnapModel(model)) {
    guard.fail(
      "wrong_endpoint_model",
      `${model} is a SubQ Snap decisions model and only works on POST /systemone. Use subq.decide() (or createDecisions() from "subq-toolkit/decisions"), or a Savant model such as "subq-savant-1.4" here.`,
      "model",
    );
  }
}

/**
 * `tool_choice_forced` (shared with Responses): forcing a call isn't supported, use "auto".
 * Live-tested on Chat 2026-12-05: "required" returns 200, finish "stop" and no tool call.
 */
export function guardToolChoice(guard: Guard, body: Json): void {
  const tc = body.tool_choice;
  if (tc === undefined || tc === null || tc === "auto" || tc === "none") return;
  if (tc === "required" || isObject(tc)) {
    guard.fix({
      code: "tool_choice_forced",
      message:
        guard.endpoint === "chat"
          ? 'SubQ silently ignores forced tool calls (tool_choice "required" or a named function): it answers without calling a tool and without an error. Sent tool_choice "auto" instead, so the model decides; check the reply for tool calls yourself.'
          : 'SubQ does not support forcing a tool call (tool_choice "required" or a named function); sent tool_choice "auto" instead, so the model decides.',
      param: "tool_choice",
      from: tc,
      to: "auto",
    });
    body.tool_choice = "auto";
  }
}

// ---------------------------------------------------------------------------
// Chat guards
// ---------------------------------------------------------------------------

export async function guardChat(guard: Guard, body: Json): Promise<ChatGuardInfo> {
  guardModel(guard, body);
  guardStop(guard, body);
  guardN(guard, body);

  guardLegacyFunctions(guard, body);
  guardToolChoice(guard, body);
  guardTemperature(guard, body);
  guardEffort(guard, body);
  guardMaxCompletionTokens(guard, body);
  guardLowMaxTokens(guard, body);
  guardLogprobs(guard, body);
  guardAudio(guard, body);
  guardWebSearchOptions(guard, body);
  guardMetadata(guard, body);
  guardChatSchemas(guard, body);

  return guardChatContent(guard, body);
}

/** `stop_limits`: at most 4 sequences of at most 256 characters. Always throws. */
function guardStop(guard: Guard, body: Json): void {
  const stop = body.stop;
  if (stop === undefined || stop === null) return;
  const list = Array.isArray(stop) ? stop : [stop];
  if (list.length > 4) guard.fail("stop_limits", `SubQ accepts at most 4 stop sequences; got ${list.length}.`, "stop");
  list.forEach((s, i) => {
    if (typeof s === "string" && s.length > 256) {
      guard.fail("stop_limits", `stop sequence ${i} is ${s.length} characters; SubQ allows at most 256.`, Array.isArray(stop) ? `stop[${i}]` : "stop");
    }
  });
}

/** `n_range`: n must be an integer from 1 to 8. Always throws. */
function guardN(guard: Guard, body: Json): void {
  const n = body.n;
  if (n === undefined || n === null) return;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 8) {
    guard.fail("n_range", `n must be an integer from 1 to 8; got ${JSON.stringify(n)}.`, "n");
  }
}

/** `legacy_functions`: `functions` / `function_call` become `tools` / `tool_choice`. */
function guardLegacyFunctions(guard: Guard, body: Json): void {
  const hasFunctions = body.functions !== undefined && body.functions !== null;
  const hasCall = body.function_call !== undefined && body.function_call !== null;
  if (!hasFunctions && !hasCall) {
    delete body.functions;
    delete body.function_call;
    return;
  }

  const tools: unknown[] = Array.isArray(body.tools) ? [...body.tools] : [];
  if (Array.isArray(body.functions)) {
    for (const fn of body.functions) tools.push({ type: "function", function: fn });
  }
  let toolChoice: unknown = body.tool_choice;
  if (hasCall && toolChoice === undefined) {
    const fc = body.function_call;
    toolChoice = isObject(fc) && typeof fc.name === "string" ? { type: "function", function: { name: fc.name } } : fc;
  }

  guard.fix({
    code: "legacy_functions",
    message: "SubQ rejects the legacy functions / function_call parameters; converted them to tools / tool_choice.",
    param: hasFunctions ? "functions" : "function_call",
    from: { functions: body.functions, function_call: body.function_call },
    to: { tools, tool_choice: toolChoice },
  });
  delete body.functions;
  delete body.function_call;
  if (tools.length > 0) body.tools = tools;
  if (toolChoice !== undefined) body.tool_choice = toolChoice;
}

/** `temperature_not_1`: any value but 1 returns 400 unsupported_value on Chat. */
function guardTemperature(guard: Guard, body: Json): void {
  const t = body.temperature;
  if (t === undefined || t === null || t === 1) return;
  guard.fix({
    code: "temperature_not_1",
    message: "SubQ Savant only accepts temperature 1 on Chat Completions; removed it.",
    param: "temperature",
    from: t,
    to: undefined,
  });
  delete body.temperature;
}

/** `effort_none` and `reasoning_disabled`: reasoning can't be turned off; use "low". */
function guardEffort(guard: Guard, body: Json): void {
  if (body.reasoning_effort === "none") {
    guard.fix({
      code: "effort_none",
      message: 'SubQ Savant always reasons; reasoning_effort "none" is rejected, so "low" was sent instead.',
      param: "reasoning_effort",
      from: "none",
      to: "low",
    });
    body.reasoning_effort = "low";
  }
  const r = body.reasoning;
  if (isObject(r) && (r.effort === "none" || r.enabled === false)) {
    const keep = typeof body.reasoning_effort === "string" && body.reasoning_effort !== "none";
    guard.fix({
      code: "reasoning_disabled",
      message: 'SubQ Savant always reasons; a reasoning object that turns it off is rejected. Removed it and sent reasoning_effort "low".',
      param: "reasoning",
      from: r,
      to: { reasoning_effort: keep ? body.reasoning_effort : "low" },
    });
    delete body.reasoning;
    if (!keep) body.reasoning_effort = "low";
  }
}

/**
 * `max_completion_tokens` (info level): live-tested 2026-12-05, SubQ accepts it, but it
 * documents max_tokens (which includes reasoning), so it is renamed to keep the budget predictable.
 */
function guardMaxCompletionTokens(guard: Guard, body: Json): void {
  if (!("max_completion_tokens" in body)) return;
  const v = body.max_completion_tokens;
  if (v === undefined) {
    delete body.max_completion_tokens;
    return;
  }
  const hasMax = body.max_tokens !== undefined && body.max_tokens !== null;
  guard.fix({
    code: "max_completion_tokens",
    message: hasMax
      ? "max_completion_tokens: SubQ accepts it but documents max_tokens; both were set, so max_completion_tokens was dropped and max_tokens kept, so the reasoning budget is predictable."
      : "max_completion_tokens: SubQ accepts it but documents max_tokens; renamed so the reasoning budget is predictable.",
    param: "max_completion_tokens",
    from: v,
    to: hasMax ? body.max_tokens : v,
    level: "info",
  });
  delete body.max_completion_tokens;
  if (!hasMax && v !== null) body.max_tokens = v;
}

/** `low_max_tokens`: warn only; reasoning shares this budget. */
function guardLowMaxTokens(guard: Guard, body: Json): void {
  const mt = body.max_tokens;
  if (typeof mt === "number" && mt < LOW_MAX_TOKENS) {
    guard.note({
      code: "low_max_tokens",
      message: `max_tokens ${mt} includes reasoning on SubQ, so the reply may come back empty or cut off. SubQ recommends more than 16,000, or omitting it.`,
      param: "max_tokens",
      from: mt,
    });
  }
}

/** `logprobs`: logprobs true, top_logprobs > 0 and a non-empty logit_bias are rejected. */
function guardLogprobs(guard: Guard, body: Json): void {
  const removed: Record<string, unknown> = {};
  if (body.logprobs === true) removed.logprobs = body.logprobs;
  if (typeof body.top_logprobs === "number" && body.top_logprobs > 0) removed.top_logprobs = body.top_logprobs;
  if (isObject(body.logit_bias) && Object.keys(body.logit_bias).length > 0) removed.logit_bias = body.logit_bias;
  const keys = Object.keys(removed);
  if (keys.length === 0) return;
  guard.fix({
    code: "logprobs",
    message: `SubQ does not support ${keys.join(", ")}; removed.`,
    param: keys[0],
    from: removed,
    to: undefined,
  });
  for (const k of keys) delete body[k];
}

/** `audio`: audio output is not supported. */
function guardAudio(guard: Guard, body: Json): void {
  const hasAudio = body.audio !== undefined && body.audio !== null;
  const modalities = body.modalities;
  const audioModality = Array.isArray(modalities) && modalities.includes("audio");
  if (!hasAudio && !audioModality) return;
  guard.fix({
    code: "audio",
    message: 'SubQ does not support audio output; removed audio and sent modalities ["text"].',
    param: hasAudio ? "audio" : "modalities",
    from: { audio: body.audio, modalities },
    to: { modalities: ["text"] },
  });
  delete body.audio;
  body.modalities = ["text"];
}

/** `web_search_options`: not on Chat; web search lives on Responses. */
function guardWebSearchOptions(guard: Guard, body: Json): void {
  if (body.web_search_options === undefined) return;
  guard.fix({
    code: "web_search_options",
    message:
      'SubQ Chat Completions has no web search, so web_search_options was removed. Use the Responses API with tools: [{ type: "web_search_preview" }], or subq.ask(prompt, { webSearch: true }).',
    param: "web_search_options",
    from: body.web_search_options,
    to: undefined,
  });
  delete body.web_search_options;
}

/** `strict_schema` on Chat: strict function tools and response_format json_schema. */
function guardChatSchemas(guard: Guard, body: Json): void {
  if (Array.isArray(body.tools)) {
    body.tools.forEach((tool, i) => {
      if (!isObject(tool) || !isObject(tool.function)) return;
      if (tool.function.strict !== true) return;
      applyStrictSchema(guard, tool.function, "parameters", `tools[${i}].function.parameters`);
    });
  }
  const rf = body.response_format;
  if (isObject(rf) && rf.type === "json_schema" && isObject(rf.json_schema)) {
    applyStrictSchema(guard, rf.json_schema, "schema", "response_format.json_schema.schema");
  }
}

// ---------------------------------------------------------------------------
// Content parts
// ---------------------------------------------------------------------------

interface PartRef {
  part: Json;
  param: string;
}

/** Collect every content part of every message. */
function chatParts(body: Json): PartRef[] {
  const out: PartRef[] = [];
  if (!Array.isArray(body.messages)) return out;
  body.messages.forEach((msg, mi) => {
    if (!isObject(msg) || !Array.isArray(msg.content)) return;
    msg.content.forEach((part, pi) => {
      if (isObject(part)) out.push({ part, param: `messages[${mi}].content[${pi}]` });
    });
  });
  return out;
}

/** The file fields of a chat `file` part: nested `{file:{...}}` (OpenAI shape) or flat. */
function fileFields(part: Json): Json {
  return isObject(part.file) ? part.file : part;
}

async function guardChatContent(guard: Guard, body: Json): Promise<ChatGuardInfo> {
  const parts = chatParts(body);
  const uploadedFileIds: string[] = [];
  let hasInline = false;

  // Pass 1 (sync): rows that always throw, before any download or upload happens.
  for (const { part, param } of parts) {
    const type = typeof part.type === "string" ? part.type : "";
    if (type === "input_audio" || /video/i.test(type)) {
      guard.fail("unsupported_part", `SubQ Chat Completions does not accept ${type} parts (no audio or video input).`, param);
    }
    if (type === "file") {
      const f = fileFields(part);
      const hasData = typeof f.file_data === "string" && f.file_data.length > 0;
      const hasId = typeof f.file_id === "string" && f.file_id.length > 0;
      if (f.file_url !== undefined || (typeof f.file_data === "string" && isHttpUrl(f.file_data))) {
        guard.fail("unsupported_part", "SubQ does not accept file URLs. Upload the file with subq.files.upload() and send its file_id, or inline its base64 in file_data.", param);
      }
      if (hasData && hasId) {
        guard.fail("unsupported_part", "a file part takes exactly one source: file_data or file_id, not both.", param);
      }
    }
  }

  // Pass 1b (sync): reshape file parts SubQ would reject (live-tested 2026-12-05).
  for (const { part, param } of parts) {
    if (part.type !== "file") continue;
    if (guardImageAsFile(guard, part, param)) continue;
    guardNestedFilePart(guard, part, param);
  }

  // Pass 2 (async): remote images and inline documents.
  for (const { part, param } of parts) {
    if (part.type === "image_url") {
      await guardImagePart(guard, part, param);
      const url = imageUrlOf(part);
      if (typeof url === "string" && url.startsWith("data:")) hasInline = true;
    } else if (part.type === "file") {
      const f = fileFields(part);
      if (typeof f.file_data !== "string" || f.file_data.length === 0) continue;
      const id = await guardInlineDocument(guard, part, param);
      if (id) uploadedFileIds.push(id);
      else hasInline = true;
    }
  }

  if (uploadedFileIds.length > 0) {
    guard.note({
      code: "inline_document_retained",
      message: `uploadInlineDocuments: sent inline PDF/Word data through the Files API instead (${uploadedFileIds.join(", ")}). Uploaded files are kept until you delete them.`,
      param: "messages",
      to: uploadedFileIds,
      level: "info",
    });
  }

  // `inline_too_large`: the whole request, base64 included, must stay within 25 MiB.
  if (hasInline) {
    const size = utf8Length(JSON.stringify(body), CHAT_INLINE_BODY_LIMIT);
    if (size > CHAT_INLINE_BODY_LIMIT) {
      guard.tooLarge(
        "inline_too_large",
        `the request is ${(size / 1024 / 1024).toFixed(1)} MiB with inline data; SubQ allows 25 MiB per request (about 18 MiB of file bytes). Upload large files through the Files API (subq.files.upload()) and send their file_id.`,
        "messages",
      );
    }
  }

  return { imagesSent: parts.some(({ part }) => part.type === "image_url"), uploadedFileIds };
}

/**
 * `image_as_file`: a file part whose inline bytes are PNG, JPEG or WebP. SubQ Chat rejects
 * images sent as document input (400 unsupported_file_type, live-tested 2026-12-05), so the
 * part becomes an `image_url` part with a base64 data URI. Returns true when it converted.
 * (An uploaded image's file_id can't be checked locally; it is rejected the same way.)
 */
function guardImageAsFile(guard: Guard, part: Json, param: string): boolean {
  const f = fileFields(part);
  if (typeof f.file_data !== "string" || f.file_data.length === 0) return false;
  const inline = readInline(f.file_data);
  if (!inline) return false;
  const mediaType = sniffImageType(headBytes(inline.base64));
  if (!mediaType) return false;
  guard.fix({
    code: "image_as_file",
    message:
      "SubQ Chat does not accept images as file parts (400 unsupported_file_type); sent it as an image_url part with a base64 data URI instead.",
    param,
    from: "file",
    to: "image_url",
  });
  for (const key of Object.keys(part)) delete part[key];
  part.type = "image_url";
  part.image_url = { url: `data:${mediaType};base64,${inline.base64}` };
  return true;
}

/**
 * `nested_file_part`: the OpenAI-style nested `{type:"file", file:{...}}` part works on SubQ
 * Chat only for PDFs (400 unsupported_file_type "Nested file parts support only PDF files",
 * live-tested 2026-12-05). The flat SubQ shape `{type:"file", filename, file_data|file_id}`
 * works for other documents, so a nested part known not to be a PDF is flattened. A nested
 * `file_id` with no filename can't be checked locally and is left as sent.
 */
function guardNestedFilePart(guard: Guard, part: Json, param: string): void {
  if (!isObject(part.file)) return;
  const f = part.file;
  const filename = typeof f.filename === "string" ? f.filename : undefined;
  if (!isNonPdf(f, filename)) return;
  guard.fix({
    code: "nested_file_part",
    message:
      'SubQ Chat accepts nested {type:"file", file:{...}} parts only for PDFs; flattened it to the SubQ shape {type:"file", filename, file_data|file_id}, which works for other documents.',
    param,
    from: "nested",
    to: "flat",
  });
  delete part.file;
  for (const [k, v] of Object.entries(f)) part[k] = v;
}

/** True only when the part is known not to be a PDF (from the bytes, declared type or filename). */
function isNonPdf(f: Json, filename: string | undefined): boolean {
  const isPdfName = filename !== undefined && /\.pdf$/i.test(filename);
  if (typeof f.file_data === "string" && f.file_data.length > 0) {
    const inline = readInline(f.file_data);
    if (!inline) return false;
    if (sniffDocumentType(headBytes(inline.base64)) === "application/pdf") return false;
    const declared = (typeof f.mime_type === "string" ? f.mime_type : inline.declaredType)?.toLowerCase();
    if (declared === "application/pdf") return false;
    return !isPdfName;
  }
  if (typeof f.file_id === "string" && f.file_id.length > 0) return filename !== undefined && !isPdfName;
  return false;
}

function imageUrlOf(part: Json): unknown {
  const iu = part.image_url;
  return isObject(iu) ? iu.url : iu;
}

/** `remote_image_url`: SubQ takes base64 data URIs only. */
async function guardImagePart(guard: Guard, part: Json, param: string): Promise<void> {
  const url = imageUrlOf(part);
  if (typeof url !== "string" || !isHttpUrl(url)) return;
  if (!guard.ctx.fetchRemoteImages) {
    guard.fail(
      "remote_image_url",
      "SubQ does not accept image URLs, only base64 data URIs. Inline the image yourself, or pass fetchRemoteImages: true to createSubq() so the toolkit downloads and inlines it.",
      `${param}.image_url.url`,
    );
  }
  // Downloading is a fix: strict mode throws before any network call.
  guard.fix({
    code: "remote_image_url",
    message: "SubQ does not accept image URLs; downloaded the image and inlined it as a base64 data URI (fetchRemoteImages).",
    param: `${param}.image_url.url`,
    from: url,
    to: "data URI",
  });
  const img = await downloadRemoteImage(guard, url, `${param}.image_url.url`);
  const dataUri = `data:${img.mediaType};base64,${bytesToBase64(img.bytes)}`;
  if (isObject(part.image_url)) part.image_url.url = dataUri;
  else part.image_url = { url: dataUri };
}

/**
 * `inline_document_retained`: inline PDF/Word on Chat is stored by SubQ and can't be deleted.
 * Warn only; with uploadInlineDocuments the bytes go through the Files API instead.
 * Returns the new file id when uploaded.
 */
async function guardInlineDocument(guard: Guard, part: Json, param: string): Promise<string | undefined> {
  const f = fileFields(part);
  const fileData = f.file_data as string;
  const inline = readInline(fileData);
  if (!inline) return undefined;
  const filename = typeof f.filename === "string" ? f.filename : undefined;
  const declared = typeof f.mime_type === "string" ? f.mime_type : inline.declaredType;
  const docType = isPdfOrWord(headBytes(inline.base64), filename, declared);
  if (!docType) return undefined;

  if (!guard.ctx.uploadInlineDocuments) {
    guard.note({
      code: "inline_document_retained",
      message:
        "SubQ stores inline PDF and Word data sent on Chat Completions, and the API can't delete it (under zero data retention it is rejected). Upload it with subq.files.upload() and send file_id, or set uploadInlineDocuments: true.",
      param: `${param}.file_data`,
    });
    return undefined;
  }

  if (inline.size > UPLOAD_FILE_LIMIT) {
    guard.tooLarge("inline_document_retained", `the document is ${inline.size} bytes; the Files API limit is 50 MiB per file.`, `${param}.file_data`);
  }
  const bytes = decodeInline(guard, inline, "inline_document_retained", `${param}.file_data`);
  const id = await guard.ctx.upload(
    { bytes, filename: filename ?? `document${extensionFor(docType)}`, mimeType: docType },
    guard.ctx.signal,
  );
  // Keep the caller's shape: nested `file: { file_id }` (PDF) or flat `file_id` (any format).
  if (isObject(part.file)) part.file = { file_id: id };
  else {
    delete part.file_data;
    delete part.filename;
    delete part.mime_type;
    part.file_id = id;
  }
  return id;
}

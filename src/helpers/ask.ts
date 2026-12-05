// subq.ask(): one question, one answer (SPEC §5.3).
//
// It always streams internally and assembles the result, because Node's fetch gives up
// after 300 s without response headers, and a long reasoning phase can take longer than
// that (SPEC §7.5). A stream sends its headers at once; the idle timeout takes over.

import type { SubqClient } from "../client";
import { estimateCost, type CostEstimate } from "../cost";
import { sniffImageType, toBytes, bytesToBase64 } from "../util/base64";
import { finalText, reasoningText, webSearchQueries } from "./output";
import { ReasoningTraceFilter } from "./reasoning";
import type { ResponseUsage } from "openai/resources/responses/responses";
import type { SubqCompletionUsage, SubqReasoningEffort, SubqResponse } from "../subq-types";

/** The instruction added for `webSearch: true`: SubQ leaves `tool_choice` on auto, so ask for a search. */
export const WEB_SEARCH_INSTRUCTION = "Search the web before answering, and verify facts against current sources.";

/** A file for `ask()`: an uploaded file id, or bytes to send. */
export type AskFile =
  | string
  | { fileId: string; kind?: "file" | "image" }
  | { data: Uint8Array | ArrayBuffer | Blob; filename: string; mimeType?: string };

export interface AskDelta {
  type: "text" | "reasoning";
  delta: string;
}

export interface AskOptions {
  system?: string;
  effort?: SubqReasoningEffort;
  /** `max_tokens` on Chat, `max_output_tokens` on Responses. Includes reasoning. */
  maxTokens?: number;
  /**
   * File ids (`file_…`) or bytes. On Chat, images are sent inline and other files are
   * uploaded through the Files API first (inline PDF/Word on Chat is kept by SubQ and can't
   * be deleted). On Responses, bytes are always uploaded first.
   */
  files?: AskFile[];
  /** Called with each piece of answer text and readable reasoning as it streams. */
  onDelta?: (d: AskDelta) => void;
  /** Default "chat"; `webSearch: true` always uses "responses". */
  endpoint?: "chat" | "responses";
  /** Use Responses with `web_search_preview` and ask the model to search. */
  webSearch?: boolean;
  signal?: AbortSignal;
  /** Default: the client's `savantModel`. */
  model?: string;
}

export interface AskResult {
  /** The answer (on Responses, the last message item, preferring `phase: "final_answer"`). */
  text: string;
  /** Readable reasoning; encrypted traces are left out. */
  reasoning: string;
  usage: SubqCompletionUsage | ResponseUsage | null;
  cost: CostEstimate | null;
  requestId: string | null;
  /** Chat only: the answer stopped at the token limit but still has text. */
  truncated: boolean;
  endpoint: "chat" | "responses";
  model: string;
  /** Responses only: the queries any web searches ran. */
  webSearchQueries: string[];
}

type AskClient = Pick<SubqClient, "chat" | "responses" | "files" | "config">;

type Part = Record<string, unknown>;

/** Turn `files` into content parts for the chosen endpoint, uploading where needed. */
async function fileParts(client: AskClient, files: AskFile[], endpoint: "chat" | "responses", signal?: AbortSignal): Promise<{ parts: Part[]; images: boolean }> {
  let images = false;
  const parts: Part[] = [];
  for (const f of files) {
    if (typeof f === "string" || "fileId" in f) {
      const fileId = typeof f === "string" ? f : f.fileId;
      const isImage = typeof f !== "string" && f.kind === "image";
      images ||= isImage;
      if (endpoint === "chat") parts.push({ type: "file", file: { file_id: fileId } });
      else parts.push(isImage ? { type: "input_image", file_id: fileId } : { type: "input_file", file_id: fileId });
      continue;
    }
    const bytes = await toBytes(f.data);
    const imageType = sniffImageType(bytes);
    if (imageType) images = true;
    if (endpoint === "chat" && imageType) {
      // Chat takes images only as base64 data URIs.
      parts.push({ type: "image_url", image_url: { url: `data:${imageType};base64,${bytesToBase64(bytes)}` } });
      continue;
    }
    const uploaded = await client.files.upload(bytes, {
      filename: f.filename,
      ...(f.mimeType ? { mimeType: f.mimeType } : {}),
      ...(signal ? { signal } : {}),
    });
    if (endpoint === "chat") parts.push({ type: "file", file: { file_id: uploaded.id } });
    else parts.push(imageType ? { type: "input_image", file_id: uploaded.id } : { type: "input_file", file_id: uploaded.id });
  }
  return { parts, images };
}

/** Ask one question. Used as `subq.ask(prompt, opts)`. */
export async function ask(client: AskClient, prompt: string, opts: AskOptions = {}): Promise<AskResult> {
  const endpoint = opts.webSearch ? "responses" : (opts.endpoint ?? "chat");
  const model = opts.model ?? client.config.savantModel;
  const reqOpts = opts.signal ? { signal: opts.signal } : undefined;
  const filter = new ReasoningTraceFilter();
  const emitReasoning = (piece: string) => {
    if (piece) opts.onDelta?.({ type: "reasoning", delta: piece });
  };
  const { parts, images } = opts.files?.length ? await fileParts(client, opts.files, endpoint, opts.signal) : { parts: [], images: false };

  if (endpoint === "chat") {
    const content = parts.length ? [{ type: "text", text: prompt }, ...parts] : prompt;
    const messages = [...(opts.system ? [{ role: "system" as const, content: opts.system }] : []), { role: "user" as const, content }];
    const stream = await client.chat.completions.create(
      {
        model,
        messages: messages as never,
        stream: true,
        stream_options: { include_usage: true },
        ...(opts.effort ? { reasoning_effort: opts.effort } : {}),
        ...(opts.maxTokens !== undefined ? { max_tokens: opts.maxTokens } : {}),
      },
      reqOpts,
    );
    let text = "";
    let finish: string | null = null;
    let usage: SubqCompletionUsage | null = null;
    let replyModel = model;
    for await (const chunk of stream) {
      if (chunk.usage) usage = chunk.usage;
      if (chunk.model) replyModel = chunk.model;
      const choice = chunk.choices?.find((c) => c.index === 0) ?? chunk.choices?.[0];
      if (!choice) continue;
      const d = choice.delta;
      if (typeof d?.reasoning === "string" && d.reasoning) emitReasoning(filter.push(d.reasoning));
      if (typeof d?.content === "string" && d.content) {
        text += d.content;
        opts.onDelta?.({ type: "text", delta: d.content });
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }
    emitReasoning(filter.flush());
    return {
      text,
      reasoning: filter.text,
      usage,
      cost: usage ? estimateCost(usage as unknown as Record<string, unknown>, { model: replyModel, imagesSent: images, prices: client.config.prices }) : null,
      requestId: stream.requestId,
      truncated: finish === "length",
      endpoint,
      model: replyModel,
      webSearchQueries: [],
    };
  }

  // Responses
  const instructions = [opts.system, opts.webSearch ? WEB_SEARCH_INSTRUCTION : undefined].filter(Boolean).join("\n\n");
  const input = parts.length ? [{ role: "user", content: [{ type: "input_text", text: prompt }, ...parts] }] : prompt;
  const stream = await client.responses.create(
    {
      model,
      input: input as never,
      stream: true,
      ...(instructions ? { instructions } : {}),
      ...(opts.webSearch ? { tools: [{ type: "web_search_preview" }] as never } : {}),
      ...(opts.effort ? { reasoning: { effort: opts.effort } } : {}),
      ...(opts.maxTokens !== undefined ? { max_output_tokens: opts.maxTokens } : {}),
    },
    reqOpts,
  );
  let response: SubqResponse | undefined;
  let streamedText = "";
  for await (const event of stream) {
    if (event.type === "response.output_text.delta") {
      streamedText += event.delta;
      opts.onDelta?.({ type: "text", delta: event.delta });
    } else if (event.type === "response.reasoning_text.delta") {
      emitReasoning(filter.push(event.delta));
    } else if (event.type === "response.completed") {
      response = event.response as unknown as SubqResponse;
    }
  }
  emitReasoning(filter.flush());
  const usage = response?.usage ?? null;
  const replyModel = response?.model || model;
  return {
    text: response ? finalText(response) : streamedText,
    reasoning: response ? reasoningText(response) || filter.text : filter.text,
    usage,
    cost: usage ? estimateCost(usage as unknown as Record<string, unknown>, { model: replyModel, imagesSent: images, prices: client.config.prices }) : null,
    requestId: stream.requestId,
    truncated: false, // Responses truncation throws SubqTruncatedError (SPEC §6.3)
    endpoint,
    model: replyModel,
    webSearchQueries: response ? webSearchQueries(response) : [],
  };
}

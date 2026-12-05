// subq.responses (SPEC §5.1, §6.3).
// `retrieve` and `delete` are not offered: GET/DELETE /responses/{id} are undocumented
// and ship only after the live suite confirms them (SPEC §10.2).

import type { ResponseCreateParamsNonStreaming, ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
import type { Stream } from "openai/streaming";
import type { ClientCore } from "../client";
import { estimateCost } from "../cost";
import { SubqStreamIncompleteError, SubqTruncatedError } from "../errors";
import { headBytes, readInline } from "../guards/content";
import { MIN_OUTPUT_TOKENS } from "../guards/responses";
import { finalText } from "../helpers/output";
import { sniffImageType } from "../util/base64";
import type {
  SubqRequestOptions,
  SubqResponse,
  SubqResponseCreateParams,
  SubqResponseCreateParamsNonStreaming,
  SubqResponseCreateParamsStreaming,
  SubqResponseResult,
  SubqResponseStreamEvent,
  SubqStream,
} from "../subq-types";

/** Is this one part (or flat input item) an image as SubQ will receive it? */
function partIsImage(p: unknown): boolean {
  if (!p || typeof p !== "object") return false;
  const part = p as { type?: unknown; file_data?: unknown };
  if (part.type === "input_image") return true;
  // The guards send an image found in input_file.file_data as input_image (part_type_mismatch).
  if (part.type === "input_file" && typeof part.file_data === "string" && part.file_data) {
    const inline = readInline(part.file_data);
    return !!inline && sniffImageType(headBytes(inline.base64)) !== undefined;
  }
  return false;
}

/** True when the Responses input carries an image part (flat or inside a message). */
export function responsesHasImages(input: unknown): boolean {
  if (!Array.isArray(input)) return false;
  return input.some((item) => {
    if (partIsImage(item)) return true;
    const content = item && typeof item === "object" ? (item as { content?: unknown }).content : undefined;
    return Array.isArray(content) && content.some(partIsImage);
  });
}

/**
 * The §6.3 Responses rule: SubQ can report `status: "completed"` with
 * `incomplete_details: null` when the reply was cut off, and the only sign is
 * `usage.output_tokens >= max_output_tokens` (the value sent: the request's, raised to
 * SubQ's floor of 16 the way the guards raise it). Always throws.
 */
export function checkResponseTruncation(response: SubqResponse, maxOutputTokens: number | null | undefined, requestId: string | null): void {
  const outputTokens = response.usage?.output_tokens;
  const hitCap = typeof maxOutputTokens === "number" && typeof outputTokens === "number" && outputTokens >= maxOutputTokens;
  const incomplete = response.status === "incomplete" && response.incomplete_details?.reason === "max_output_tokens";
  if (!hitCap && !incomplete) return;
  throw new SubqTruncatedError(
    `SubQ stopped at max_output_tokens (${maxOutputTokens ?? "?"}; used ${outputTokens ?? "?"}): the reply is cut off.`,
    {
      endpoint: "responses",
      code: "max_output_tokens",
      partial: finalText(response),
      usage: response.usage,
      ...(requestId ? { requestId } : {}),
    },
  );
}

export class SubqResponses {
  constructor(private readonly core: ClientCore) {}

  /**
   * Create a response. Guarded (inline files and images are uploaded through the Files API
   * by default). `model` defaults to the client's `savantModel`. With `stream: true` it
   * returns a checked openai `Stream`: errors are `SubqError`s, `response.failed` and
   * `response.incomplete` throw SubqStreamIncompleteError, and truncation is checked after
   * `response.completed`.
   */
  create(params: SubqResponseCreateParamsStreaming, opts?: SubqRequestOptions): Promise<SubqStream<SubqResponseStreamEvent>>;
  create(params: SubqResponseCreateParamsNonStreaming, opts?: SubqRequestOptions): Promise<SubqResponseResult>;
  create(params: SubqResponseCreateParams, opts?: SubqRequestOptions): Promise<SubqStream<SubqResponseStreamEvent> | SubqResponseResult>;
  async create(
    params: SubqResponseCreateParams,
    opts?: SubqRequestOptions,
  ): Promise<SubqStream<SubqResponseStreamEvent> | SubqResponseResult> {
    const { core } = this;
    const model = params.model ?? core.config.savantModel;
    const body = { ...params, model };
    const imagesSent = responsesHasImages(params.input);
    // The guards raise max_output_tokens below 16 to 16; compare against what was sent.
    const requestedMax = params.max_output_tokens;
    const maxOutputTokens = typeof requestedMax === "number" ? Math.max(MIN_OUTPUT_TOKENS, requestedMax) : requestedMax;
    const reqOpts = core.requestOptions(opts);

    if (params.stream) {
      const { data, request_id } = await core.call("responses", () =>
        core.openai.responses.create(body as unknown as ResponseCreateParamsStreaming, reqOpts).withResponse(),
      );
      let completed: SubqResponse | undefined;
      return core.wrapStream(data as unknown as Stream<SubqResponseStreamEvent>, "responses", request_id, {
        onItem(event) {
          if (event.type === "response.completed") {
            completed = event.response as unknown as SubqResponse;
          } else if (event.type === "response.failed" || event.type === "response.incomplete") {
            // The transport normally raises this first; this is the backstop.
            const r = event.response as unknown as SubqResponse;
            const code = r.error?.code ?? r.incomplete_details?.reason ?? event.type.slice("response.".length);
            const message = r.error?.message ?? `The stream ended with ${event.type}`;
            throw new SubqStreamIncompleteError(`${message} (${code})`, {
              endpoint: "responses",
              code: String(code),
              raw: event,
              ...(request_id ? { requestId: request_id } : {}),
            });
          }
        },
        onEnd() {
          if (completed) checkResponseTruncation(completed, maxOutputTokens, request_id);
        },
      });
    }

    const { data, request_id } = await core.call("responses", () =>
      core.openai.responses.create(body as unknown as ResponseCreateParamsNonStreaming, reqOpts).withResponse(),
    );
    const response = data as unknown as SubqResponse;
    checkResponseTruncation(response, maxOutputTokens, request_id);
    const cost = response.usage
      ? estimateCost(response.usage as unknown as Record<string, unknown>, {
          model: response.model || model,
          imagesSent,
          prices: core.config.prices,
        })
      : null;
    return core.withMeta(response, { requestId: request_id, cost, truncated: false });
  }
}

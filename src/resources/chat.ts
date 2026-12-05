// subq.chat.completions (SPEC §5.1, §6.3).
// Guards run in the transport; this layer fills the default model, replays encrypted
// reasoning traces when asked, maps errors, checks for truncation and attaches cost.

import type {
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
} from "openai/resources/chat/completions";
import type { Stream } from "openai/streaming";
import type { ClientCore } from "../client";
import { estimateCost } from "../cost";
import { SubqTruncatedError } from "../errors";
import { applyReasoningReplay } from "../helpers/reasoning";
import type {
  SubqChatCompletion,
  SubqChatCompletionChunk,
  SubqChatCompletionCreateParams,
  SubqChatCompletionCreateParamsNonStreaming,
  SubqChatCompletionCreateParamsStreaming,
  SubqChatCompletionResult,
  SubqCompletionUsage,
  SubqRequestOptions,
  SubqStream,
} from "../subq-types";

const TRUNCATED_EMPTY =
  "SubQ stopped at the token limit before writing an answer (finish_reason \"length\" with no content): " +
  "reasoning used the whole max_tokens allowance.";
const TRUNCATED_PARTIAL = "SubQ stopped at the token limit (finish_reason \"length\"); the answer is cut off.";

/** True when any message carries an image part (cost then becomes a range unless usage splits it). */
export function chatHasImages(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  return messages.some(
    (m) =>
      m !== null &&
      typeof m === "object" &&
      Array.isArray((m as { content?: unknown }).content) &&
      ((m as { content: unknown[] }).content as unknown[]).some(
        (p) => p !== null && typeof p === "object" && (p as { type?: unknown }).type === "image_url",
      ),
  );
}

interface ChoiceState {
  content: string;
  finishReason: string | null;
}

/**
 * The §6.3 Chat rules, shared by plain and streamed replies:
 * - `finish_reason: "length"` with empty content always throws (reasoning ate the budget);
 * - with `throwOnLength`, any `"length"` throws;
 * - otherwise the result is just marked `truncated`.
 * Returns whether the reply was truncated.
 */
export function checkChatTruncation(
  choices: ChoiceState[],
  usage: unknown,
  opts: { throwOnLength: boolean; requestId: string | null },
): boolean {
  let truncated = false;
  for (const c of choices) {
    if (c.finishReason !== "length") continue;
    truncated = true;
    const base = { endpoint: "chat" as const, code: "max_tokens", partial: c.content, usage, ...(opts.requestId ? { requestId: opts.requestId } : {}) };
    if (!c.content.trim()) throw new SubqTruncatedError(TRUNCATED_EMPTY, base);
    if (opts.throwOnLength) throw new SubqTruncatedError(TRUNCATED_PARTIAL, base);
  }
  return truncated;
}

export class SubqChatCompletions {
  constructor(private readonly core: ClientCore) {}

  /**
   * Create a chat completion. Guarded, typed with SubQ's fields (`message.reasoning`,
   * cached and multimodal usage). `model` defaults to the client's `savantModel`.
   * With `stream: true` it returns an openai `Stream` whose errors are `SubqError`s and
   * which checks for truncation after the final chunk.
   */
  create(params: SubqChatCompletionCreateParamsStreaming, opts?: SubqRequestOptions): Promise<SubqStream<SubqChatCompletionChunk>>;
  create(params: SubqChatCompletionCreateParamsNonStreaming, opts?: SubqRequestOptions): Promise<SubqChatCompletionResult>;
  create(
    params: SubqChatCompletionCreateParams,
    opts?: SubqRequestOptions,
  ): Promise<SubqStream<SubqChatCompletionChunk> | SubqChatCompletionResult>;
  async create(
    params: SubqChatCompletionCreateParams,
    opts?: SubqRequestOptions,
  ): Promise<SubqStream<SubqChatCompletionChunk> | SubqChatCompletionResult> {
    const { core } = this;
    const model = params.model ?? core.config.savantModel;
    const messages = core.config.replayReasoningTrace ? applyReasoningReplay(params.messages) : params.messages;
    const body = { ...params, model, messages };
    const imagesSent = chatHasImages(messages);
    const reqOpts = core.requestOptions(opts);

    if (params.stream) {
      const { data, request_id } = await core.call("chat", () =>
        core.openai.chat.completions.create(body as unknown as ChatCompletionCreateParamsStreaming, reqOpts).withResponse(),
      );
      const choices: ChoiceState[] = [];
      let usage: SubqCompletionUsage | null | undefined;
      return core.wrapStream(data as unknown as Stream<SubqChatCompletionChunk>, "chat", request_id, {
        onItem(chunk) {
          if (chunk.usage) usage = chunk.usage;
          for (const choice of chunk.choices ?? []) {
            const state = (choices[choice.index] ??= { content: "", finishReason: null });
            if (typeof choice.delta?.content === "string") state.content += choice.delta.content;
            if (choice.finish_reason) state.finishReason = choice.finish_reason;
          }
        },
        onEnd() {
          checkChatTruncation(choices.filter(Boolean), usage, { throwOnLength: core.config.throwOnLength, requestId: request_id });
        },
      });
    }

    const { data, request_id } = await core.call("chat", () =>
      core.openai.chat.completions.create(body as unknown as ChatCompletionCreateParamsNonStreaming, reqOpts).withResponse(),
    );
    const completion = data as unknown as SubqChatCompletion;
    const truncated = checkChatTruncation(
      (completion.choices ?? []).map((c) => ({
        content: typeof c.message?.content === "string" ? c.message.content : "",
        finishReason: c.finish_reason ?? null,
      })),
      completion.usage,
      { throwOnLength: core.config.throwOnLength, requestId: request_id },
    );
    const cost = completion.usage
      ? estimateCost(completion.usage as unknown as Record<string, unknown>, {
          model: completion.model || model,
          imagesSent,
          prices: core.config.prices,
        })
      : null;
    return core.withMeta(completion, { requestId: request_id, cost, truncated });
  }
}

export class SubqChat {
  readonly completions: SubqChatCompletions;
  constructor(core: ClientCore) {
    this.completions = new SubqChatCompletions(core);
  }
}

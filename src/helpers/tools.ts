// runTools(): a function-calling loop for Chat or Responses (SPEC §5.3).
//
// - Every model call streams internally (SPEC §7.5).
// - All tool calls of one turn run in parallel.
// - Responses: turns chain with `previous_response_id`, and `tools` + `instructions` are
//   resent every turn because SubQ doesn't inherit them. Only the outputs for the calls of
//   the immediately preceding response are sent. If the first chained call fails with
//   403 zero_data_retention (nothing is stored), the loop falls back to resending the
//   full input each turn.
// - Reaching `maxRounds` while the model still wants tools throws SubqToolLoopError.

import type { SubqClient } from "../client";
import { estimateCost, type CostEstimate } from "../cost";
import { SubqError, SubqToolLoopError, isSubqError } from "../errors";
import { finalText, reasoningText } from "./output";
import { ReasoningTraceFilter } from "./reasoning";
import type { AskDelta } from "./ask";
import type { SubqChatMessageParam, SubqCompletionUsage, SubqReasoningEffort, SubqResponse } from "../subq-types";

export interface ToolContext {
  signal?: AbortSignal;
  /** The call id SubQ gave this call. */
  callId: string;
  name: string;
  /** 1-based model turn that asked for this call. */
  round: number;
}

export interface ToolDefinition<A = any> {
  description?: string;
  /** JSON Schema for the arguments. With `strict: true` the guards fix it into strict shape. */
  parameters: Record<string, unknown>;
  strict?: boolean;
  /** Runs the tool. Return a string, or anything JSON-serialisable. */
  run(args: A, ctx: ToolContext): unknown | Promise<unknown>;
}

export interface ToolCallRecord {
  round: number;
  callId: string;
  name: string;
  /** The raw JSON arguments string from the model. */
  arguments: string;
  /** What was sent back to the model. */
  output: string;
  /** Set when the arguments didn't parse, the tool was unknown, or `run` threw. */
  error?: string;
}

export interface RunToolsOptions {
  client: Pick<SubqClient, "chat" | "responses" | "config">;
  /** Default "chat". */
  endpoint?: "chat" | "responses";
  /** A prompt, or Chat messages / Responses input items. */
  input: string | SubqChatMessageParam[] | unknown[];
  tools: Record<string, ToolDefinition>;
  /** Most model calls in one run. Default 8. */
  maxRounds?: number;
  /** System prompt (Chat) or `instructions` (Responses, resent every turn). */
  instructions?: string;
  model?: string;
  effort?: SubqReasoningEffort;
  /** `max_tokens` / `max_output_tokens` for each turn. */
  maxTokens?: number;
  signal?: AbortSignal;
  onDelta?: (d: AskDelta) => void;
  /** Called after each tool call finishes. */
  onToolCall?: (call: ToolCallRecord) => void;
}

export interface RunToolsResult {
  text: string;
  reasoning: string;
  /** Model calls made. */
  rounds: number;
  toolCalls: ToolCallRecord[];
  /** Summed over every turn, or null when no turn reported usage. */
  cost: CostEstimate | null;
  requestIds: string[];
  /** Chat: the whole conversation, ready to continue. */
  messages?: SubqChatMessageParam[];
  /** Responses: the last response id (for `previous_response_id`). */
  responseId?: string;
  /** Responses: true when the loop fell back to resending the full input (ZDR). */
  zeroDataRetentionFallback?: boolean;
}

interface PendingCall {
  callId: string;
  name: string;
  arguments: string;
}

/** Add two cost estimates (ranges add end to end). */
function addCost(a: CostEstimate | null, b: CostEstimate | null): CostEstimate | null {
  if (!a) return b;
  if (!b) return a;
  const r = (x: number) => Math.round(x * 1e8) / 1e8;
  const range =
    a.range || b.range
      ? { min: r((a.range?.min ?? a.usd) + (b.range?.min ?? b.usd)), max: r((a.range?.max ?? a.usd) + (b.range?.max ?? b.usd)) }
      : undefined;
  return {
    usd: r(a.usd + b.usd),
    ...(range ? { range } : {}),
    approximate: a.approximate || b.approximate,
    breakdown: {
      textInputTokens: a.breakdown.textInputTokens + b.breakdown.textInputTokens,
      imageInputTokens: a.breakdown.imageInputTokens + b.breakdown.imageInputTokens,
      cachedInputTokens: a.breakdown.cachedInputTokens + b.breakdown.cachedInputTokens,
      outputTokens: a.breakdown.outputTokens + b.breakdown.outputTokens,
    },
    pricesAsOf: a.pricesAsOf,
  };
}

/** Run every call of one turn in parallel and record what went back to the model. */
async function runCalls(calls: PendingCall[], tools: Record<string, ToolDefinition>, round: number, opts: RunToolsOptions): Promise<ToolCallRecord[]> {
  return Promise.all(
    calls.map(async (call): Promise<ToolCallRecord> => {
      const rec: ToolCallRecord = { round, callId: call.callId, name: call.name, arguments: call.arguments, output: "" };
      const tool = Object.prototype.hasOwnProperty.call(tools, call.name) ? tools[call.name] : undefined;
      if (!tool) {
        rec.error = `Unknown tool: ${call.name}`;
      } else {
        let args: unknown;
        try {
          args = call.arguments.trim() ? JSON.parse(call.arguments) : {};
        } catch {
          rec.error = `The arguments for ${call.name} were not valid JSON.`;
        }
        // A cancelled run never starts a tool: tools can have side effects.
        if (!rec.error && opts.signal?.aborted) {
          throw new SubqError("Request aborted: runTools was cancelled before running the tools.", {
            endpoint: "local",
            code: "aborted",
            cause: opts.signal.reason,
          });
        }
        if (!rec.error) {
          try {
            const out = await tool.run(args, { callId: call.callId, name: call.name, round, ...(opts.signal ? { signal: opts.signal } : {}) });
            rec.output = typeof out === "string" ? out : (JSON.stringify(out ?? null) ?? "null");
          } catch (err) {
            if (opts.signal?.aborted) throw err; // a cancelled run stops, it doesn't report back
            rec.error = err instanceof Error ? err.message : String(err);
          }
        }
      }
      if (rec.error) rec.output = JSON.stringify({ error: rec.error });
      opts.onToolCall?.(rec);
      return rec;
    }),
  );
}

function loopError(maxRounds: number, pending: PendingCall[]): SubqToolLoopError {
  return new SubqToolLoopError(
    `runTools reached maxRounds (${maxRounds}) and the model still asked for tools (${pending.map((c) => c.name).join(", ")}). ` +
      "Raise maxRounds, or check that the tools return what the model needs.",
    { endpoint: "local", code: "max_rounds", raw: pending },
  );
}

async function runChat(opts: RunToolsOptions, maxRounds: number): Promise<RunToolsResult> {
  const { client, tools } = opts;
  const model = opts.model ?? client.config.savantModel;
  const messages: SubqChatMessageParam[] =
    typeof opts.input === "string"
      ? [...(opts.instructions ? [{ role: "system" as const, content: opts.instructions }] : []), { role: "user", content: opts.input }]
      : [...(opts.instructions ? [{ role: "system" as const, content: opts.instructions }] : []), ...(opts.input as SubqChatMessageParam[])];
  const toolParams = Object.entries(tools).map(([name, t]) => ({
    type: "function" as const,
    function: { name, parameters: t.parameters, ...(t.description ? { description: t.description } : {}), ...(t.strict !== undefined ? { strict: t.strict } : {}) },
  }));
  const toolCalls: ToolCallRecord[] = [];
  const requestIds: string[] = [];
  let cost: CostEstimate | null = null;

  for (let round = 1; ; round++) {
    const stream = await client.chat.completions.create(
      {
        model,
        messages,
        tools: toolParams,
        tool_choice: "auto",
        stream: true,
        stream_options: { include_usage: true },
        ...(opts.effort ? { reasoning_effort: opts.effort } : {}),
        ...(opts.maxTokens !== undefined ? { max_tokens: opts.maxTokens } : {}),
      },
      opts.signal ? { signal: opts.signal } : undefined,
    );
    if (stream.requestId) requestIds.push(stream.requestId);
    const filter = new ReasoningTraceFilter();
    let content = "";
    let usage: SubqCompletionUsage | null = null;
    const pending: Array<PendingCall | undefined> = [];
    for await (const chunk of stream) {
      if (chunk.usage) usage = chunk.usage;
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const d = choice.delta;
      if (typeof d?.reasoning === "string" && d.reasoning) {
        const piece = filter.push(d.reasoning);
        if (piece) opts.onDelta?.({ type: "reasoning", delta: piece });
      }
      if (typeof d?.content === "string" && d.content) {
        content += d.content;
        opts.onDelta?.({ type: "text", delta: d.content });
      }
      // Tool-call deltas arrive by index: the id and name once, the arguments in pieces.
      for (const tc of d?.tool_calls ?? []) {
        const slot = (pending[tc.index] ??= { callId: "", name: "", arguments: "" });
        if (tc.id) slot.callId = tc.id;
        if (tc.function?.name && slot.name !== tc.function.name) slot.name += tc.function.name;
        if (tc.function?.arguments) slot.arguments += tc.function.arguments;
      }
    }
    const tail = filter.flush();
    if (tail) opts.onDelta?.({ type: "reasoning", delta: tail });
    if (usage) cost = addCost(cost, estimateCost(usage as unknown as Record<string, unknown>, { model, prices: client.config.prices }));

    const calls = pending.filter((c): c is PendingCall => !!c && !!c.name);
    if (calls.length === 0) {
      messages.push({ role: "assistant", content });
      return { text: content, reasoning: filter.text, rounds: round, toolCalls, cost, requestIds, messages };
    }
    if (round >= maxRounds) throw loopError(maxRounds, calls);

    calls.forEach((c, i) => {
      if (!c.callId) c.callId = `call_${round}_${i}`;
    });
    messages.push({
      role: "assistant",
      content: content || null,
      tool_calls: calls.map((c) => ({ id: c.callId, type: "function" as const, function: { name: c.name, arguments: c.arguments } })),
      ...(client.config.replayReasoningTrace && filter.traces.length ? { reasoning_content: filter.traces.join(" ") } : {}),
    });
    const records = await runCalls(calls, tools, round, opts);
    toolCalls.push(...records);
    for (const r of records) messages.push({ role: "tool", tool_call_id: r.callId, content: r.output });
  }
}

/**
 * The first chained call failed because nothing was stored: `403 zero_data_retention`, or
 * `404 response_not_found`, which is what the docs list for previous_response_id under ZDR.
 */
const isZdrError = (err: unknown): boolean =>
  isSubqError(err) && ((err.status === 403 && err.code === "zero_data_retention") || (err.status === 404 && err.code === "response_not_found"));

async function runResponses(opts: RunToolsOptions, maxRounds: number): Promise<RunToolsResult> {
  const { client, tools } = opts;
  const model = opts.model ?? client.config.savantModel;
  const toolParams = Object.entries(tools).map(([name, t]) => ({
    type: "function" as const,
    name,
    parameters: t.parameters,
    ...(t.description ? { description: t.description } : {}),
    ...(t.strict !== undefined ? { strict: t.strict } : {}),
  }));
  const firstInput: unknown[] = typeof opts.input === "string" ? [{ role: "user", content: opts.input }] : [...opts.input];
  const toolCalls: ToolCallRecord[] = [];
  const requestIds: string[] = [];
  let cost: CostEstimate | null = null;
  let previousId: string | undefined;
  let outputs: unknown[] = [];
  let fullInput: unknown[] | undefined; // set once the ZDR fallback is on
  let zdr = false;

  const turn = async (round: number): Promise<SubqResponse> => {
    const chained = round > 1 && !zdr;
    const input = round === 1 ? (typeof opts.input === "string" ? opts.input : firstInput) : zdr ? fullInput : outputs;
    const stream = await client.responses.create(
      {
        model,
        input: input as never,
        // `tools` and `instructions` aren't inherited through previous_response_id: resend both.
        tools: toolParams as never,
        tool_choice: "auto",
        stream: true,
        ...(opts.instructions ? { instructions: opts.instructions } : {}),
        ...(chained && previousId ? { previous_response_id: previousId } : {}),
        ...(opts.effort ? { reasoning: { effort: opts.effort } } : {}),
        ...(opts.maxTokens !== undefined ? { max_output_tokens: opts.maxTokens } : {}),
      },
      opts.signal ? { signal: opts.signal } : undefined,
    );
    if (stream.requestId) requestIds.push(stream.requestId);
    let completed: SubqResponse | undefined;
    const filter = new ReasoningTraceFilter();
    for await (const event of stream) {
      if (event.type === "response.output_text.delta") opts.onDelta?.({ type: "text", delta: event.delta });
      else if (event.type === "response.reasoning_text.delta") {
        const piece = filter.push(event.delta);
        if (piece) opts.onDelta?.({ type: "reasoning", delta: piece });
      } else if (event.type === "response.completed") completed = event.response as unknown as SubqResponse;
    }
    const tail = filter.flush();
    if (tail) opts.onDelta?.({ type: "reasoning", delta: tail });
    if (!completed) {
      // The transport guarantees response.completed; this only guards against odd servers.
      throw new SubqToolLoopError("A Responses turn ended without response.completed.", { endpoint: "responses", code: "no_response" });
    }
    return completed;
  };

  let lastCalls: unknown[] = [];
  for (let round = 1; ; round++) {
    let response: SubqResponse;
    try {
      response = await turn(round);
    } catch (err) {
      if (round !== 2 || zdr || !isZdrError(err)) throw err;
      // Zero data retention: nothing was stored, so previous_response_id can't work.
      // Resend the whole history from here on.
      zdr = true;
      fullInput = [...firstInput, ...lastCalls, ...outputs];
      response = await turn(round);
    }
    if (response.usage) {
      cost = addCost(cost, estimateCost(response.usage as unknown as Record<string, unknown>, { model, prices: client.config.prices }));
    }
    const fnCalls = (response.output ?? []).filter(
      (it): it is Extract<typeof it, { type: "function_call" }> => (it as { type?: string }).type === "function_call",
    ) as unknown as Array<{ call_id: string; name: string; arguments: string }>;
    if (fnCalls.length === 0) {
      return {
        text: finalText(response),
        reasoning: reasoningText(response),
        rounds: round,
        toolCalls,
        cost,
        requestIds,
        responseId: response.id,
        ...(zdr ? { zeroDataRetentionFallback: true } : {}),
      };
    }
    const calls: PendingCall[] = fnCalls.map((c) => ({ callId: c.call_id, name: c.name, arguments: c.arguments ?? "" }));
    if (round >= maxRounds) throw loopError(maxRounds, calls);

    const records = await runCalls(calls, tools, round, opts);
    toolCalls.push(...records);
    // Only the outputs for this response's calls go to the next turn.
    outputs = records.map((r) => ({ type: "function_call_output", call_id: r.callId, output: r.output }));
    lastCalls = calls.map((c) => ({ type: "function_call", call_id: c.callId, name: c.name, arguments: c.arguments }));
    previousId = response.id;
    if (zdr && fullInput) fullInput.push(...lastCalls, ...outputs);
  }
}

/** Run a tool-calling loop until the model answers without asking for tools. */
export async function runTools(opts: RunToolsOptions): Promise<RunToolsResult> {
  const maxRounds = opts.maxRounds ?? 8;
  if (!Number.isInteger(maxRounds) || maxRounds < 1) {
    throw new SubqToolLoopError(`maxRounds must be a positive integer; got ${String(opts.maxRounds)}.`, { endpoint: "local", code: "validation_error" });
  }
  return (opts.endpoint ?? "chat") === "responses" ? runResponses(opts, maxRounds) : runChat(opts, maxRounds);
}

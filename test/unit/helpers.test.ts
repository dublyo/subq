// ask, runTools, output helpers and the reasoning-trace filter. Mocked fetch only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSubq,
  finalText,
  reasoningText,
  webSearchQueries,
  runTools,
  ReasoningTraceFilter,
  stripReasoningTrace,
  isReasoningTrace,
  SubqToolLoopError,
  WEB_SEARCH_INSTRUCTION,
} from "../../src/index";
import { applyReasoningReplay } from "../../src/helpers/reasoning";

const KEY = "sk-test-not-a-real-key-000000";
const BASE = "https://api.subq.test/v1";
const TRACE = "rt1.3.QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=";

interface Call {
  url: string;
  body: Record<string, any>;
}
type Handler = (call: Call) => Response;

function mockFetch(handlers: Handler[]) {
  const calls: Call[] = [];
  const queue = [...handlers];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("data:")) return new Response(""); // openai's FormData probe
    const call: Call = { url, body: typeof init?.body === "string" ? JSON.parse(init.body) : {} };
    calls.push(call);
    const h = queue.shift();
    if (!h) throw new Error(`unexpected request ${url}`);
    return h(call);
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "x-request-id": "req_json" } });

function sse(frames: string[]): Response {
  const text = frames.join("");
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < text.length; i += 5) c.enqueue(enc.encode(text.slice(i, i + 5)));
      c.close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", "x-request-id": "req_sse" } });
}

const chunk = (delta: Record<string, unknown>, finish: string | null = null, usage?: unknown) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "subq-savant-1.4", choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
const usageChunk = (usage: unknown) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "subq-savant-1.4", choices: [], usage })}\n\n`;
const DONE = "data: [DONE]\n\n";
const ev = (obj: { type: string } & Record<string, unknown>) => `event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`;

function resp(id: string, output: unknown[], usage = { input_tokens: 100, output_tokens: 20, total_tokens: 120 }) {
  return { id, object: "response", created_at: 1, status: "completed", model: "subq-savant-1.4", output, usage, error: null, incomplete_details: null };
}
const completedStream = (r: ReturnType<typeof resp>) =>
  sse([ev({ type: "response.created", sequence_number: 0, response: { ...r, status: "in_progress", output: [] } }), ev({ type: "response.completed", sequence_number: 1, response: r })]);
const message = (text: string, phase?: string) => ({
  id: `msg_${text.length}`,
  type: "message",
  role: "assistant",
  status: "completed",
  ...(phase ? { phase } : {}),
  content: [{ type: "output_text", text, annotations: [] }],
});

const client = (fetchFn: typeof fetch, extra: Parameters<typeof createSubq>[0] = {}) =>
  createSubq({ apiKey: KEY, baseURL: BASE, fetch: fetchFn, onWarning: () => {}, maxRetries: 0, ...extra });

beforeEach(() => vi.stubEnv("SUBQ_API_KEY", ""));
afterEach(() => vi.unstubAllEnvs());

// ---------------------------------------------------------------------------

describe("output helpers", () => {
  it("finalText takes the last message, preferring phase final_answer, never the joined output_text", () => {
    const r = {
      output_text: "Let me look that up.Final.",
      output: [
        { type: "reasoning", content: [{ type: "reasoning_text", text: "think" }] },
        message("Let me look that up."),
        { type: "web_search_call", action: { type: "search", queries: ["a", "b"], query: "a" } },
        message("Final.", "final_answer"),
        message("Trailing note."),
      ],
    };
    expect(finalText(r)).toBe("Final.");
    expect(finalText({ output: [message("One."), message("Two.")] })).toBe("Two.");
    expect(finalText({ output: [] })).toBe("");
    expect(finalText({ choices: [{ message: { content: "chat answer" } }] })).toBe("chat answer");
  });

  it("reasoningText drops encrypted traces; webSearchQueries collects every query", () => {
    expect(reasoningText({ choices: [{ message: { reasoning: TRACE } }] })).toBe("");
    expect(reasoningText({ choices: [{ message: { reasoning: "plain words" } }] })).toBe("plain words");
    const r = {
      output: [
        { type: "reasoning", content: [{ type: "reasoning_text", text: "step one" }] },
        { type: "reasoning", content: [{ type: "reasoning_text", text: TRACE }] },
        { type: "web_search_call", action: { queries: ["q1", "q2"] } },
        { type: "web_search_call", action: { query: "q3" } },
      ],
    };
    expect(reasoningText(r)).toBe("step one");
    expect(webSearchQueries(r)).toEqual(["q1", "q2", "q3"]);
  });
});

describe("reasoning traces", () => {
  it("detects and strips traces", () => {
    expect(isReasoningTrace(TRACE)).toBe(true);
    expect(isReasoningTrace("rt1.2.")).toBe(false);
    expect(stripReasoningTrace(`thinking ${TRACE} more`)).toBe("thinking  more");
    expect(stripReasoningTrace("art is fine")).toBe("art is fine");
  });

  it("buffers a trace split across deltas so no piece of it is shown", () => {
    const f = new ReasoningTraceFilter();
    const shown: string[] = [];
    for (const piece of ["r", "t1", ".3.", "QUJDREVG", "R0hJSktMTU5PUFFSU1RVVldYWVo="]) shown.push(f.push(piece));
    shown.push(f.flush());
    expect(shown.join("")).toBe("");
    expect(f.traces).toEqual([TRACE]);
  });

  it("passes readable reasoning through, including words that start like a trace", () => {
    const f = new ReasoningTraceFilter();
    let out = "";
    for (const piece of ["r", "eally ", "good r", "t", "1 idea", " art"]) out += f.push(piece);
    out += f.flush();
    expect(out).toBe("really good rt1 idea art");
    expect(f.traces).toEqual([]);
    expect(f.text).toBe(out);
  });

  it("applyReasoningReplay copies traces into reasoning_content without mutating", () => {
    const msgs = [{ role: "assistant", content: "x", reasoning: TRACE }, { role: "assistant", content: "y", reasoning: "plain" }];
    const out = applyReasoningReplay(msgs) as Array<Record<string, unknown>>;
    expect(out[0]).toEqual({ role: "assistant", content: "x", reasoning_content: TRACE });
    expect(out[1]).toBe(msgs[1]);
    expect(msgs[0]!.reasoning).toBe(TRACE);
  });
});

describe("ask", () => {
  it("streams Chat internally, filters a split trace from onDelta, and returns text, usage, cost and requestId", async () => {
    const { fetch, calls } = mockFetch([
      () =>
        sse([
          ": keepalive\n\n",
          chunk({ role: "assistant", reasoning: "rt1.3.QUJD" }),
          chunk({ reasoning: "REVGR0hJSktMTU5PUFFSU1RVVldYWVo=" }),
          chunk({ content: "Forty" }),
          chunk({ content: "-two" }, "stop"),
          usageChunk({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }),
          DONE,
        ]),
    ]);
    const deltas: Array<{ type: string; delta: string }> = [];
    const res = await client(fetch).ask("What is 6 x 7?", { system: "Be brief.", effort: "low", maxTokens: 32000, onDelta: (d) => deltas.push(d) });

    const body = calls[0]!.body;
    expect(calls[0]!.url).toBe(`${BASE}/chat/completions`);
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.reasoning_effort).toBe("low");
    expect(body.max_tokens).toBe(32000);
    expect(body.messages).toEqual([
      { role: "system", content: "Be brief." },
      { role: "user", content: "What is 6 x 7?" },
    ]);

    expect(res.text).toBe("Forty-two");
    expect(res.reasoning).toBe("");
    expect(deltas.filter((d) => d.type === "reasoning")).toEqual([]);
    expect(deltas.map((d) => d.delta).join("")).toBe("Forty-two");
    expect(res.usage).toMatchObject({ prompt_tokens: 10, completion_tokens: 5 });
    expect(res.cost?.usd).toBeCloseTo((10 * 0.1 + 5 * 0.5) / 1e6, 10);
    expect(res.requestId).toBe("req_sse");
    expect(res.truncated).toBe(false);
    expect(res.endpoint).toBe("chat");
  });

  it("inlines images on Chat as data URIs and sends file ids as file parts", async () => {
    const { fetch, calls } = mockFetch([() => sse([chunk({ content: "ok" }, "stop"), DONE])]);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    await client(fetch).ask("Describe", { files: ["file_doc", { data: png, filename: "a.png" }] });
    const content = calls[0]!.body.messages[0].content;
    expect(content[0]).toEqual({ type: "text", text: "Describe" });
    expect(content[1]).toEqual({ type: "file", file: { file_id: "file_doc" } });
    expect(content[2].type).toBe("image_url");
    expect(content[2].image_url.url).toMatch(/^data:image\/png;base64,/);
  });

  it("webSearch uses Responses with web_search_preview and a search instruction", async () => {
    const final = resp("resp_ws", [
      { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", queries: ["news today"], query: "news today" } },
      message("Here is the news.", "final_answer"),
    ]);
    const { fetch, calls } = mockFetch([
      () =>
        sse([
          ev({ type: "response.created", sequence_number: 0, response: { ...final, status: "in_progress", output: [] } }),
          ev({ type: "response.output_text.delta", sequence_number: 1, item_id: "m", output_index: 1, content_index: 0, delta: "Here is the news." }),
          ev({ type: "response.completed", sequence_number: 2, response: final }),
        ]),
    ]);
    const res = await client(fetch).ask("What's new?", { webSearch: true, system: "Be factual." });
    const body = calls[0]!.body;
    expect(calls[0]!.url).toBe(`${BASE}/responses`);
    expect(body.tools).toEqual([{ type: "web_search_preview" }]);
    expect(body.instructions).toBe(`Be factual.\n\n${WEB_SEARCH_INSTRUCTION}`);
    expect(body.tool_choice).toBeUndefined();
    expect(res.text).toBe("Here is the news.");
    expect(res.webSearchQueries).toEqual(["news today"]);
    expect(res.endpoint).toBe("responses");
    expect(res.cost).not.toBeNull();
  });
});

describe("runTools", () => {
  const tools = {
    add: {
      description: "Add two numbers",
      parameters: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"], additionalProperties: false },
      run: vi.fn(async ({ a, b }: { a: number; b: number }) => a + b),
    },
    echo: {
      parameters: { type: "object", properties: { s: { type: "string" } }, required: ["s"], additionalProperties: false },
      run: vi.fn(async ({ s }: { s: string }) => ({ said: s })),
    },
  };

  it("Chat: assembles tool-call deltas by index, runs calls in parallel and sends the results back", async () => {
    const { fetch, calls } = mockFetch([
      () =>
        sse([
          chunk({ tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "add", arguments: '{"a":' } }] }),
          chunk({ tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "echo", arguments: "" } }] }),
          chunk({ tool_calls: [{ index: 0, function: { arguments: "2,\"b\":3}" } }, { index: 1, function: { arguments: '{"s":"hi"}' } }] }, "tool_calls"),
          usageChunk({ prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 }),
          DONE,
        ]),
      () => sse([chunk({ content: "2+3=5" }, "stop"), usageChunk({ prompt_tokens: 80, completion_tokens: 5, total_tokens: 85 }), DONE]),
    ]);
    const subq = client(fetch);
    const res = await runTools({ client: subq, input: "add 2 and 3, echo hi", tools, instructions: "Use tools." });

    expect(res.text).toBe("2+3=5");
    expect(res.rounds).toBe(2);
    expect(res.toolCalls.map((c) => [c.name, c.output])).toEqual([
      ["add", "5"],
      ["echo", '{"said":"hi"}'],
    ]);
    expect(calls[0]!.body.tools[0]).toMatchObject({ type: "function", function: { name: "add", description: "Add two numbers" } });
    expect(calls[0]!.body.tool_choice).toBe("auto");
    const second = calls[1]!.body.messages as Array<Record<string, any>>;
    expect(second[0]).toEqual({ role: "system", content: "Use tools." });
    expect(second[2]).toMatchObject({ role: "assistant", tool_calls: [{ id: "call_a" }, { id: "call_b" }] });
    expect(second[3]).toEqual({ role: "tool", tool_call_id: "call_a", content: "5" });
    expect(second[4]).toEqual({ role: "tool", tool_call_id: "call_b", content: '{"said":"hi"}' });
    expect(res.cost?.usd).toBeCloseTo((130 * 0.1 + 15 * 0.5) / 1e6, 10);
    expect(res.messages?.at(-1)).toEqual({ role: "assistant", content: "2+3=5" });
  });

  it("reports a bad tool call back to the model instead of crashing", async () => {
    const { fetch, calls } = mockFetch([
      () => sse([chunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "nope", arguments: "{}" } }] }, "tool_calls"), DONE]),
      () => sse([chunk({ content: "sorry" }, "stop"), DONE]),
    ]);
    const res = await runTools({ client: client(fetch), input: "x", tools });
    expect(res.toolCalls[0]!.error).toMatch(/Unknown tool/);
    expect(calls[1]!.body.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "c1" });
  });

  it("throws SubqToolLoopError at maxRounds", async () => {
    const toolTurn = () => sse([chunk({ tool_calls: [{ index: 0, id: "c", type: "function", function: { name: "add", arguments: '{"a":1,"b":1}' } }] }, "tool_calls"), DONE]);
    const { fetch, calls } = mockFetch([toolTurn, toolTurn]);
    await expect(runTools({ client: client(fetch), input: "loop", tools, maxRounds: 2 })).rejects.toBeInstanceOf(SubqToolLoopError);
    expect(calls).toHaveLength(2);
  });

  it("Responses: chains with previous_response_id, resends tools + instructions, sends only the last outputs", async () => {
    const r1 = resp("resp_1", [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "add", arguments: '{"a":1,"b":2}', status: "completed" }]);
    const r2 = resp("resp_2", [{ type: "function_call", id: "fc_2", call_id: "call_2", name: "echo", arguments: '{"s":"x"}', status: "completed" }]);
    const r3 = resp("resp_3", [message("Done: 3, x", "final_answer")]);
    const { fetch, calls } = mockFetch([() => completedStream(r1), () => completedStream(r2), () => completedStream(r3)]);
    const res = await runTools({ client: client(fetch), endpoint: "responses", input: "go", tools, instructions: "Be careful." });

    expect(res.text).toBe("Done: 3, x");
    expect(res.rounds).toBe(3);
    expect(res.responseId).toBe("resp_3");
    expect(calls[0]!.body.input).toBe("go");
    expect(calls[0]!.body.previous_response_id).toBeUndefined();
    for (const c of calls) {
      expect(c.body.instructions).toBe("Be careful.");
      expect(c.body.tools.map((t: { name: string }) => t.name)).toEqual(["add", "echo"]);
    }
    expect(calls[1]!.body.previous_response_id).toBe("resp_1");
    expect(calls[1]!.body.input).toEqual([{ type: "function_call_output", call_id: "call_1", output: "3" }]);
    expect(calls[2]!.body.previous_response_id).toBe("resp_2");
    expect(calls[2]!.body.input).toEqual([{ type: "function_call_output", call_id: "call_2", output: '{"said":"x"}' }]);
  });

  it("Responses: falls back to resending the full input on 403 zero_data_retention", async () => {
    const r1 = resp("resp_1", [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "add", arguments: '{"a":2,"b":2}', status: "completed" }]);
    const r2 = resp("resp_2", [message("4", "final_answer")]);
    const { fetch, calls } = mockFetch([
      () => completedStream(r1),
      () => json({ error: { message: "Responses are not stored under ZDR", type: "permission_error", code: "zero_data_retention" } }, 403),
      () => completedStream(r2),
    ]);
    const res = await runTools({ client: client(fetch), endpoint: "responses", input: "2+2?", tools });
    expect(res.text).toBe("4");
    expect(res.zeroDataRetentionFallback).toBe(true);
    expect(calls[2]!.body.previous_response_id).toBeUndefined();
    expect(calls[2]!.body.input).toEqual([
      { role: "user", content: "2+2?" },
      { type: "function_call", call_id: "call_1", name: "add", arguments: '{"a":2,"b":2}' },
      { type: "function_call_output", call_id: "call_1", output: "4" },
    ]);
  });

  it("Responses: falls back on 404 response_not_found (the documented ZDR reply for previous_response_id)", async () => {
    const r1 = resp("resp_1", [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "add", arguments: '{"a":2,"b":2}', status: "completed" }]);
    const r2 = resp("resp_2", [message("4", "final_answer")]);
    const { fetch, calls } = mockFetch([
      () => completedStream(r1),
      () => json({ error: { message: "Response not found", type: "not_found_error", code: "response_not_found" } }, 404),
      () => completedStream(r2),
    ]);
    const res = await runTools({ client: client(fetch), endpoint: "responses", input: "2+2?", tools });
    expect(res.text).toBe("4");
    expect(res.zeroDataRetentionFallback).toBe(true);
    expect(calls[2]!.body.previous_response_id).toBeUndefined();
    expect(calls[2]!.body.input).toEqual([
      { role: "user", content: "2+2?" },
      { type: "function_call", call_id: "call_1", name: "add", arguments: '{"a":2,"b":2}' },
      { type: "function_call_output", call_id: "call_1", output: "4" },
    ]);
  });
});

describe("cancelling mid-stream", () => {
  /** An SSE body that sends `frames`, then stays open until the request is aborted. */
  function hangingSse(frames: string[]): Response {
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const f of frames) c.enqueue(enc.encode(f));
      },
      pull: () => new Promise(() => {}),
    });
    return new Response(body, { headers: { "content-type": "text/event-stream", "x-request-id": "req_sse" } });
  }

  it("ask() rejects with code aborted instead of returning the partial reply", async () => {
    const { fetch } = mockFetch([() => hangingSse([chunk({ content: "The answer is" })])]);
    const ac = new AbortController();
    const err = await client(fetch)
      .ask("q", { signal: ac.signal, onDelta: (d) => d.type === "text" && ac.abort() })
      .then(
        (r) => r,
        (e: unknown) => e,
      );
    expect(err).toMatchObject({ code: "aborted" });
  });

  it("runTools never runs a tool after the caller cancelled", async () => {
    const call = { index: 0, id: "call_1", type: "function", function: { name: "add", arguments: '{"a":1,"b":2}' } };
    const { fetch } = mockFetch([() => hangingSse([chunk({ tool_calls: [call] }), chunk({ content: "x" })])]);
    const ac = new AbortController();
    const run = vi.fn(async () => 3);
    const err = await runTools({
      client: client(fetch),
      input: "1+2",
      signal: ac.signal,
      onDelta: (d) => d.type === "text" && ac.abort(),
      tools: { add: { description: "add", parameters: { type: "object", properties: {} }, run } },
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "aborted" });
    expect(run).not.toHaveBeenCalled();
  });
});

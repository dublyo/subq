import { describe, expect, it, vi } from "vitest";
import { applyGuards } from "../../src/guards";
import { downloadRemoteImage, Guard } from "../../src/guards/content";
import { isSubqError, SubqGuardError, SubqPayloadTooLargeError } from "../../src/errors";
import type { GuardContext, SubqWarning, UploadRequest } from "../../src/types";
import { bytesToBase64 } from "../../src/util/base64";

const CHAT = "/v1/chat/completions";
const MODEL = "subq-savant-1.4";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 2, 0, 0, 0, 3, 8, 2, 0, 0, 0]);
const PDF = new TextEncoder().encode("%PDF-1.7\n%âã\n1 0 obj\n<<>>\nendobj\n");
const TXT = new TextEncoder().encode("The secret word is heliotrope.");

function makeCtx(over: Partial<GuardContext> = {}) {
  const warnings: SubqWarning[] = [];
  const uploads: UploadRequest[] = [];
  const baseFetch = vi.fn(async () => {
    throw new Error("network is not allowed in unit tests");
  }) as unknown as typeof fetch;
  const ctx: GuardContext = {
    strict: false,
    // Record every warning; the real warner dedups per client, tests want to see each one.
    warn: (w) => warnings.push(w),
    fetchRemoteImages: false,
    autoUploadFiles: true,
    uploadInlineDocuments: false,
    upload: async (f) => {
      uploads.push(f);
      return `file_up${uploads.length}`;
    },
    baseFetch,
    ...over,
  };
  return { ctx, warnings, uploads };
}

function chat(extra: Record<string, unknown> = {}, content: unknown = "hi") {
  return { model: MODEL, messages: [{ role: "user", content }], ...extra };
}

async function fix(body: Record<string, unknown>, over: Partial<GuardContext> = {}) {
  const c = makeCtx(over);
  const res = await applyGuards(CHAT, body, c.ctx);
  return { ...res, ...c };
}

async function strictError(body: Record<string, unknown>, over: Partial<GuardContext> = {}) {
  const c = makeCtx({ strict: true, ...over });
  const err = await applyGuards(CHAT, body, c.ctx).then(
    () => undefined,
    (e: unknown) => e,
  );
  return { err: err as SubqGuardError | undefined, ...c };
}

function codes(ws: SubqWarning[]) {
  return ws.map((w) => w.code);
}

describe("chat guards: fixable rows (fix mode warns once, strict mode throws)", () => {
  const cases: Array<{ code: string; body: Record<string, unknown>; check: (b: Record<string, unknown>) => void }> = [
    {
      code: "temperature_not_1",
      body: chat({ temperature: 0.2 }),
      check: (b) => expect(b).not.toHaveProperty("temperature"),
    },
    {
      code: "effort_none",
      body: chat({ reasoning_effort: "none" }),
      check: (b) => expect(b.reasoning_effort).toBe("low"),
    },
    {
      code: "reasoning_disabled",
      body: chat({ reasoning: { enabled: false } }),
      check: (b) => {
        expect(b).not.toHaveProperty("reasoning");
        expect(b.reasoning_effort).toBe("low");
      },
    },
    {
      code: "max_completion_tokens",
      body: chat({ max_completion_tokens: 32_000 }),
      check: (b) => {
        expect(b).not.toHaveProperty("max_completion_tokens");
        expect(b.max_tokens).toBe(32_000);
      },
    },
    {
      code: "logprobs",
      body: chat({ logprobs: true, top_logprobs: 5, logit_bias: { "50256": -100 } }),
      check: (b) => {
        expect(b).not.toHaveProperty("logprobs");
        expect(b).not.toHaveProperty("top_logprobs");
        expect(b).not.toHaveProperty("logit_bias");
      },
    },
    {
      code: "audio",
      body: chat({ audio: { voice: "alloy", format: "mp3" }, modalities: ["text", "audio"] }),
      check: (b) => {
        expect(b).not.toHaveProperty("audio");
        expect(b.modalities).toEqual(["text"]);
      },
    },
    {
      code: "web_search_options",
      body: chat({ web_search_options: {} }),
      check: (b) => expect(b).not.toHaveProperty("web_search_options"),
    },
    {
      code: "legacy_functions",
      body: chat({ functions: [{ name: "f", parameters: { type: "object", properties: {} } }], function_call: "auto" }),
      check: (b) => {
        expect(b).not.toHaveProperty("functions");
        expect(b).not.toHaveProperty("function_call");
        expect(b.tools).toEqual([{ type: "function", function: { name: "f", parameters: { type: "object", properties: {} } } }]);
        expect(b.tool_choice).toBe("auto");
      },
    },
    {
      code: "tool_choice_forced",
      body: chat({ tools: [{ type: "function", function: { name: "f" } }], tool_choice: "required" }),
      check: (b) => expect(b.tool_choice).toBe("auto"),
    },
    {
      code: "nested_file_part",
      body: chat({}, [{ type: "file", file: { filename: "note.txt", file_data: `data:text/plain;base64,${bytesToBase64(TXT)}` } }]),
      check: (b) =>
        expect((b.messages as Array<{ content: unknown[] }>)[0]!.content[0]).toEqual({
          type: "file",
          filename: "note.txt",
          file_data: `data:text/plain;base64,${bytesToBase64(TXT)}`,
        }),
    },
    {
      code: "image_as_file",
      body: chat({}, [{ type: "file", file: { filename: "dot.png", file_data: `data:application/octet-stream;base64,${bytesToBase64(PNG)}` } }]),
      check: (b) =>
        expect((b.messages as Array<{ content: unknown[] }>)[0]!.content[0]).toEqual({
          type: "image_url",
          image_url: { url: `data:image/png;base64,${bytesToBase64(PNG)}` },
        }),
    },
    {
      code: "metadata_shape",
      body: chat({ metadata: { run: "a", tags: ["x", "y"], gone: null, n: 3 } }),
      check: (b) => expect(b.metadata).toEqual({ run: "a", tags: '["x","y"]', n: "3" }),
    },
    {
      code: "strict_schema",
      body: chat({
        tools: [
          {
            type: "function",
            function: { name: "f", strict: true, parameters: { type: "object", properties: { a: { type: "string" }, b: { type: "integer" } }, required: ["a"] } },
          },
        ],
      }),
      check: (b) => {
        const params = (b.tools as Array<{ function: { parameters: Record<string, unknown> } }>)[0]!.function.parameters;
        expect(params).toEqual({
          type: "object",
          properties: { a: { type: "string" }, b: { type: ["integer", "null"] } },
          required: ["a", "b"],
          additionalProperties: false,
        });
      },
    },
  ];

  for (const c of cases) {
    it(`${c.code}: fix mode rewrites the body and warns once`, async () => {
      const original = structuredClone(c.body);
      const { body, warnings } = await fix(c.body);
      c.check(body);
      expect(codes(warnings)).toEqual([c.code]);
      expect(warnings[0]!.message.length).toBeGreaterThan(10);
      // The caller's object is never changed.
      expect(c.body).toEqual(original);
    });

    it(`${c.code}: strict mode throws SubqGuardError with the code`, async () => {
      const { err, warnings } = await strictError(c.body);
      expect(err).toBeInstanceOf(SubqGuardError);
      expect(isSubqError(err)).toBe(true);
      expect(err!.code).toBe(c.code);
      expect(err!.endpoint).toBe("chat");
      expect(warnings).toEqual([]);
    });
  }

  it("legacy function_call with a name becomes a forced tool_choice, which then becomes auto", async () => {
    const { body, warnings } = await fix(chat({ functions: [{ name: "f" }], function_call: { name: "f" } }));
    expect(body.tool_choice).toBe("auto");
    expect(codes(warnings)).toEqual(["legacy_functions", "tool_choice_forced"]);
  });

  it("tool_choice naming a function is forced too", async () => {
    const { body } = await fix(chat({ tool_choice: { type: "function", function: { name: "f" } } }));
    expect(body.tool_choice).toBe("auto");
  });

  it("leaves allowed values alone", async () => {
    const input = chat({ temperature: 1, reasoning_effort: "max", tool_choice: "none", logprobs: false, logit_bias: {}, modalities: ["text"], n: 2, stop: ["a", "b"] });
    const { body, warnings } = await fix(input);
    expect(body).toEqual(input);
    expect(warnings).toEqual([]);
  });

  it("reasoning: {effort: 'none'} is also reasoning_disabled", async () => {
    const { body, warnings } = await fix(chat({ reasoning: { effort: "none" } }));
    expect(body.reasoning_effort).toBe("low");
    expect(codes(warnings)).toEqual(["reasoning_disabled"]);
  });

  it("max_completion_tokens next to max_tokens is dropped, max_tokens kept", async () => {
    const { body } = await fix(chat({ max_completion_tokens: 20_000, max_tokens: 40_000 }));
    expect(body.max_tokens).toBe(40_000);
    expect(body).not.toHaveProperty("max_completion_tokens");
  });

  it("max_completion_tokens is an info-level rename (SubQ accepts it, live-tested)", async () => {
    const { warnings } = await fix(chat({ max_completion_tokens: 32_000 }));
    expect(warnings[0]!.level).toBe("info");
    expect(warnings[0]!.message).toContain("SubQ accepts it but documents max_tokens; renamed so the reasoning budget is predictable");
  });

  it("tool_choice_forced on Chat says SubQ silently ignores forced tool calls", async () => {
    const { warnings } = await fix(chat({ tools: [{ type: "function", function: { name: "f" } }], tool_choice: "required" }));
    expect(warnings[0]!.message).toContain("silently ignores forced tool calls");
  });

  it("response_format json_object passes through untouched (it works on Chat, live-tested)", async () => {
    for (const strict of [false, true]) {
      const input = chat({ response_format: { type: "json_object" } });
      const c = makeCtx({ strict });
      const res = await applyGuards(CHAT, input, c.ctx);
      expect(res.body).toEqual(input);
      expect(c.warnings).toEqual([]);
    }
  });
});

describe("chat guards: file parts (live-tested 2026-12-05)", () => {
  const content = (b: Record<string, unknown>) => (b.messages as Array<{ content: unknown[] }>)[0]!.content;

  it("nested_file_part: a nested file_id with a non-PDF filename is flattened", async () => {
    const { body, warnings } = await fix(chat({}, [{ type: "file", file: { file_id: "file_1", filename: "notes.md" } }]));
    expect(content(body)[0]).toEqual({ type: "file", file_id: "file_1", filename: "notes.md" });
    expect(codes(warnings)).toEqual(["nested_file_part"]);
  });

  it("nested_file_part: raw base64 text with no filename is flattened (not a PDF by its bytes)", async () => {
    const { body, warnings } = await fix(chat({}, [{ type: "file", file: { file_data: bytesToBase64(TXT) } }]));
    expect(content(body)[0]).toEqual({ type: "file", file_data: bytesToBase64(TXT) });
    expect(codes(warnings)).toEqual(["nested_file_part"]);
  });

  it("nested PDFs are left nested (by bytes, by declared type, or by filename)", async () => {
    const parts = [
      { type: "file", file: { file_data: bytesToBase64(PDF) } },
      { type: "file", file: { file_data: `data:application/pdf;base64,${bytesToBase64(TXT)}` } },
      { type: "file", file: { file_id: "file_1", filename: "Report.PDF" } },
    ];
    for (const p of parts) {
      const { body, warnings } = await fix(chat({}, [p]));
      expect(content(body)[0]).toEqual(p);
      expect(codes(warnings)).not.toContain("nested_file_part");
    }
  });

  it("a nested file_id with no filename can't be checked and is left as sent", async () => {
    const p = { type: "file", file: { file_id: "file_1" } };
    const { body, warnings } = await fix(chat({}, [p]));
    expect(content(body)[0]).toEqual(p);
    expect(warnings).toEqual([]);
  });

  it("flat file parts are left alone", async () => {
    const p = { type: "file", filename: "note.txt", file_data: bytesToBase64(TXT) };
    const { body, warnings } = await fix(chat({}, [p]));
    expect(content(body)[0]).toEqual(p);
    expect(warnings).toEqual([]);
  });

  it("image_as_file: flat raw-base64 JPEG and WebP become image_url data URIs", async () => {
    const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
    const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
    for (const [bytes, type] of [[JPEG, "image/jpeg"], [WEBP, "image/webp"]] as const) {
      const { body, warnings, meta } = await fix(chat({}, [{ type: "file", filename: "x.bin", file_data: bytesToBase64(bytes) }]));
      expect(content(body)[0]).toEqual({ type: "image_url", image_url: { url: `data:${type};base64,${bytesToBase64(bytes)}` } });
      expect(codes(warnings)).toEqual(["image_as_file"]);
      expect(meta.imagesSent).toBe(true);
    }
  });

  it("image_as_file wins over nested_file_part, and the caller's body is untouched", async () => {
    const input = chat({}, [{ type: "file", file: { filename: "dot.png", file_data: bytesToBase64(PNG) } }]);
    const original = structuredClone(input);
    const { warnings } = await fix(input);
    expect(codes(warnings)).toEqual(["image_as_file"]);
    expect(input).toEqual(original);
  });

  it("uploadInlineDocuments: a nested Word file is flattened, then uploaded as a flat file_id", async () => {
    const docx = new Uint8Array([0x50, 0x4b, 3, 4, 1, 2, 3, 4]);
    const { body, warnings, uploads } = await fix(chat({}, [{ type: "file", file: { filename: "notes.docx", file_data: bytesToBase64(docx) } }]), {
      uploadInlineDocuments: true,
    });
    expect(uploads).toHaveLength(1);
    expect(content(body)[0]).toEqual({ type: "file", file_id: "file_up1" });
    expect(codes(warnings)).toEqual(["nested_file_part", "inline_document_retained"]);
  });
});

describe("chat guards: warn-only rows", () => {
  it("low_max_tokens: fix mode warns and keeps the value", async () => {
    const { body, warnings } = await fix(chat({ max_tokens: 1000 }));
    expect(body.max_tokens).toBe(1000);
    expect(codes(warnings)).toEqual(["low_max_tokens"]);
  });

  it("low_max_tokens: strict mode still only warns", async () => {
    const { err, warnings } = await strictError(chat({ max_tokens: 1000 }));
    expect(err).toBeUndefined();
    expect(codes(warnings)).toEqual(["low_max_tokens"]);
  });

  const pdfPart = { type: "file", file: { filename: "report.pdf", file_data: `data:application/pdf;base64,${bytesToBase64(PDF)}` } };

  it("inline_document_retained: fix mode warns and keeps the inline data", async () => {
    const { body, warnings, uploads } = await fix(chat({}, [{ type: "text", text: "sum" }, pdfPart]));
    expect(codes(warnings)).toEqual(["inline_document_retained"]);
    expect(uploads).toEqual([]);
    expect((body.messages as Array<{ content: unknown[] }>)[0]!.content[1]).toEqual(pdfPart);
  });

  it("inline_document_retained: strict mode still only warns", async () => {
    const { err, warnings } = await strictError(chat({}, [pdfPart]));
    expect(err).toBeUndefined();
    expect(codes(warnings)).toEqual(["inline_document_retained"]);
  });

  it("inline_document_retained: Word is detected from the filename (flat part)", async () => {
    const part = { type: "file", filename: "notes.docx", file_data: bytesToBase64(new Uint8Array([0x50, 0x4b, 3, 4, 1, 2, 3, 4])) };
    const { warnings } = await fix(chat({}, [part]));
    expect(codes(warnings)).toEqual(["inline_document_retained"]);
  });

  it("uploadInlineDocuments uploads the PDF and sends its file_id (nested shape kept)", async () => {
    const { body, warnings, uploads, meta } = await fix(chat({}, [pdfPart]), { uploadInlineDocuments: true });
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.filename).toBe("report.pdf");
    expect(uploads[0]!.mimeType).toBe("application/pdf");
    expect(uploads[0]!.bytes).toEqual(PDF);
    expect((body.messages as Array<{ content: unknown[] }>)[0]!.content[0]).toEqual({ type: "file", file: { file_id: "file_up1" } });
    expect(meta.uploadedFileIds).toEqual(["file_up1"]);
    expect(warnings[0]!.to).toEqual(["file_up1"]);
  });

  it("uploadInlineDocuments keeps the flat shape for flat parts", async () => {
    const part = { type: "file", filename: "r.pdf", file_data: bytesToBase64(PDF) };
    const { body } = await fix(chat({}, [part]), { uploadInlineDocuments: true });
    expect((body.messages as Array<{ content: unknown[] }>)[0]!.content[0]).toEqual({ type: "file", file_id: "file_up1" });
  });

  it("plain-text inline files are not reported", async () => {
    const part = { type: "file", filename: "a.txt", file_data: bytesToBase64(new TextEncoder().encode("hello")) };
    const { warnings } = await fix(chat({}, [part]));
    expect(warnings).toEqual([]);
  });
});

describe("chat guards: rows that always throw", () => {
  const throwing: Array<{ code: string; body: Record<string, unknown> }> = [
    { code: "stop_limits", body: chat({ stop: ["a", "b", "c", "d", "e"] }) },
    { code: "n_range", body: chat({ n: 9 }) },
    { code: "wrong_endpoint_model", body: { ...chat(), model: "subq-snap-1.3" } },
    { code: "retired_model", body: { ...chat(), model: "subq-preview" } },
    { code: "unsupported_part", body: chat({}, [{ type: "input_audio", input_audio: { data: "AAAA", format: "wav" } }]) },
  ];
  for (const t of throwing) {
    for (const strict of [false, true]) {
      it(`${t.code} throws in ${strict ? "strict" : "fix"} mode`, async () => {
        const c = makeCtx({ strict });
        const err = await applyGuards(CHAT, t.body, c.ctx).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(SubqGuardError);
        expect((err as SubqGuardError).code).toBe(t.code);
        expect(c.warnings).toEqual([]);
      });
    }
  }

  it("stop_limits: a sequence over 256 characters", async () => {
    const err = await applyGuards(CHAT, chat({ stop: "x".repeat(257) }), makeCtx().ctx).catch((e: unknown) => e);
    expect((err as SubqGuardError).code).toBe("stop_limits");
  });

  it("n_range: 0 and non-integers", async () => {
    for (const n of [0, 1.5, "2"]) {
      const err = await applyGuards(CHAT, chat({ n }), makeCtx().ctx).catch((e: unknown) => e);
      expect((err as SubqGuardError).code).toBe("n_range");
    }
  });

  it("retired_model hints at subq-savant-1.4; wrong_endpoint_model points to decide()", async () => {
    const e1 = (await applyGuards(CHAT, { ...chat(), model: "subq-1p2-medium" }, makeCtx().ctx).catch((e: unknown) => e)) as Error;
    expect(e1.message).toContain("subq-savant-1.4");
    const e2 = (await applyGuards(CHAT, { ...chat(), model: "subq-snap-latest" }, makeCtx().ctx).catch((e: unknown) => e)) as Error;
    expect(e2.message).toContain("decide()");
  });

  it("unsupported_part: video, file URL, and both file_data and file_id", async () => {
    const parts = [
      { type: "video_url", video_url: { url: "https://x/v.mp4" } },
      { type: "file", file: { file_url: "https://x/a.pdf" } },
      { type: "file", file: { file_data: "AAAA", file_id: "file_1" } },
      { type: "file", file_data: "https://x/a.pdf" },
    ];
    for (const p of parts) {
      const err = await applyGuards(CHAT, chat({}, [p]), makeCtx().ctx).catch((e: unknown) => e);
      expect((err as SubqGuardError).code).toBe("unsupported_part");
    }
  });

  it("inline_too_large: fix mode throws SubqPayloadTooLargeError over 25 MiB", async () => {
    const big = `data:image/png;base64,${bytesToBase64(PNG)}${"A".repeat(26 * 1024 * 1024)}`;
    const err = await applyGuards(CHAT, chat({}, [{ type: "image_url", image_url: { url: big } }]), makeCtx().ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubqPayloadTooLargeError);
    expect((err as SubqPayloadTooLargeError).code).toBe("inline_too_large");
    expect((err as Error).message).toContain("Files API");
  });

  it("inline_too_large: strict mode throws too", async () => {
    const big = bytesToBase64(PDF) + "A".repeat(26 * 1024 * 1024);
    const c = makeCtx({ strict: true });
    const err = await applyGuards(CHAT, chat({}, [{ type: "file", filename: "a.pdf", file_data: big }]), c.ctx).catch((e: unknown) => e);
    expect((err as SubqPayloadTooLargeError).code).toBe("inline_too_large");
  });

  it("a large text-only body is not inline_too_large", async () => {
    const { warnings } = await fix(chat({}, "x".repeat(26 * 1024 * 1024)));
    expect(warnings).toEqual([]);
  });
});

describe("chat guards: remote_image_url", () => {
  const url = "https://example.test/cat.png";
  const part = () => [{ type: "text", text: "what?" }, { type: "image_url", image_url: { url, detail: "auto" } }];

  function imageFetch(bytes: Uint8Array<ArrayBuffer>, headers: Record<string, string> = { "content-type": "image/png" }, status = 200) {
    return vi.fn(async (_u: unknown, _init?: RequestInit) => new Response(bytes, { status, headers })) as unknown as typeof fetch;
  }

  it("without fetchRemoteImages it throws with a hint, in fix mode", async () => {
    const c = makeCtx();
    const err = await applyGuards(CHAT, chat({}, part()), c.ctx).catch((e: unknown) => e);
    expect((err as SubqGuardError).code).toBe("remote_image_url");
    expect((err as Error).message).toContain("fetchRemoteImages");
    expect(c.ctx.baseFetch).not.toHaveBeenCalled();
  });

  it("fix mode with fetchRemoteImages downloads and inlines a data URI", async () => {
    const baseFetch = imageFetch(PNG);
    const { body, warnings, meta } = await fix(chat({}, part()), { fetchRemoteImages: true, baseFetch });
    const img = (body.messages as Array<{ content: Array<{ image_url: { url: string; detail: string } }> }>)[0]!.content[1]!.image_url;
    expect(img.url).toBe(`data:image/png;base64,${bytesToBase64(PNG)}`);
    expect(img.detail).toBe("auto");
    expect(codes(warnings)).toEqual(["remote_image_url"]);
    expect(meta.imagesSent).toBe(true);
    const init = (baseFetch as unknown as { mock: { calls: Array<[unknown, RequestInit]> } }).mock.calls[0]![1];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("strict mode with fetchRemoteImages throws before any download", async () => {
    const baseFetch = imageFetch(PNG);
    const { err } = await strictError(chat({}, part()), { fetchRemoteImages: true, baseFetch });
    expect(err!.code).toBe("remote_image_url");
    expect(baseFetch).not.toHaveBeenCalled();
  });

  it("http (not https) is refused", async () => {
    const baseFetch = imageFetch(PNG);
    const body = chat({}, [{ type: "image_url", image_url: { url: "http://example.test/a.png" } }]);
    const err = await applyGuards(CHAT, body, makeCtx({ fetchRemoteImages: true, baseFetch }).ctx).catch((e: unknown) => e);
    expect((err as SubqGuardError).code).toBe("remote_image_url");
    expect((err as Error).message).toContain("https only");
    expect(baseFetch).not.toHaveBeenCalled();
  });

  it("follows https redirects but refuses one to http (checked hop by hop)", async () => {
    const hops: string[] = [];
    const baseFetch = vi.fn(async (u: unknown, init?: RequestInit) => {
      hops.push(String(u));
      expect(init?.redirect).toBe("manual");
      if (String(u) === url) return new Response(null, { status: 301, headers: { location: "/moved.png" } });
      if (String(u) === "https://example.test/moved.png") return new Response(null, { status: 302, headers: { location: "http://10.0.0.1/admin" } });
      throw new Error(`unexpected fetch ${String(u)}`);
    }) as unknown as typeof fetch;
    const err = await applyGuards(CHAT, chat({}, part()), makeCtx({ fetchRemoteImages: true, baseFetch }).ctx).catch((e: unknown) => e);
    expect((err as SubqGuardError).code).toBe("remote_image_url");
    expect((err as Error).message).toContain("only https");
    expect(hops).toEqual([url, "https://example.test/moved.png"]);
  });

  it("follows an https-to-https redirect", async () => {
    const baseFetch = vi.fn(async (u: unknown) =>
      String(u) === url ? new Response(null, { status: 302, headers: { location: "https://cdn.example.test/cat.png" } }) : new Response(PNG, { headers: { "content-type": "image/png" } }),
    ) as unknown as typeof fetch;
    const { warnings } = await fix(chat({}, part()), { fetchRemoteImages: true, baseFetch });
    expect(codes(warnings)).toEqual(["remote_image_url"]);
    expect(baseFetch).toHaveBeenCalledTimes(2);
  });

  it("a non-image content type is refused", async () => {
    const baseFetch = imageFetch(new TextEncoder().encode("<html>"), { "content-type": "text/html" });
    const err = await applyGuards(CHAT, chat({}, part()), makeCtx({ fetchRemoteImages: true, baseFetch }).ctx).catch((e: unknown) => e);
    expect((err as SubqGuardError).code).toBe("remote_image_url");
    expect((err as Error).message).toContain("text/html");
  });

  it("a declared size over 20 MiB is refused without reading the body", async () => {
    const baseFetch = imageFetch(PNG, { "content-type": "image/png", "content-length": String(21 * 1024 * 1024) });
    const err = await applyGuards(CHAT, chat({}, part()), makeCtx({ fetchRemoteImages: true, baseFetch }).ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubqPayloadTooLargeError);
  });

  it("a streamed body over 20 MiB is cut off", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent++ > 25) c.close();
        else c.enqueue(chunk);
      },
    });
    const baseFetch = vi.fn(async () => new Response(stream, { headers: { "content-type": "image/png" } })) as unknown as typeof fetch;
    const err = await applyGuards(CHAT, chat({}, part()), makeCtx({ fetchRemoteImages: true, baseFetch }).ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubqPayloadTooLargeError);
    expect(sent).toBeLessThan(25);
  });

  it("an HTTP error is reported", async () => {
    const baseFetch = imageFetch(PNG, { "content-type": "image/png" }, 404);
    const err = await applyGuards(CHAT, chat({}, part()), makeCtx({ fetchRemoteImages: true, baseFetch }).ctx).catch((e: unknown) => e);
    expect((err as Error).message).toContain("404");
  });

  it("times out (timeout combined with the caller's signal)", async () => {
    const baseFetch = vi.fn(
      (_u: unknown, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        }),
    ) as unknown as typeof fetch;
    const outer = new AbortController();
    const guard = new Guard(makeCtx({ fetchRemoteImages: true, baseFetch, signal: outer.signal }).ctx, "chat");
    const err = await downloadRemoteImage(guard, url, "p", { timeoutMs: 20 }).catch((e: unknown) => e);
    expect((err as SubqGuardError).code).toBe("remote_image_url");
    expect((err as Error).message).toContain("timed out");
  });

  it("a caller abort surfaces as the caller's abort, not a guard error", async () => {
    const baseFetch = vi.fn(
      (_u: unknown, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        }),
    ) as unknown as typeof fetch;
    const outer = new AbortController();
    const reason = new Error("user cancelled");
    const p = applyGuards(CHAT, chat({}, part()), makeCtx({ fetchRemoteImages: true, baseFetch, signal: outer.signal }).ctx);
    setTimeout(() => outer.abort(reason), 5);
    await expect(p).rejects.toBe(reason);
  });
});

describe("chat guards: meta", () => {
  it("reports pool, stream, max tokens, images and an input estimate", async () => {
    const img = `data:image/png;base64,${bytesToBase64(PNG)}${"A".repeat(100_000)}`;
    const { meta } = await fix(
      chat({ stream: true, max_tokens: 32_000 }, [
        { type: "text", text: "x".repeat(4000) },
        { type: "image_url", image_url: { url: img } },
      ]),
    );
    expect(meta.model).toBe(MODEL);
    expect(meta.pool).toBe("savant");
    expect(meta.stream).toBe(true);
    expect(meta.maxOutputTokens).toBe(32_000);
    expect(meta.imagesSent).toBe(true);
    // 4,000 chars of text ≈ 1,000 tokens + a flat 1,600 for the image; the base64 is not counted as text.
    expect(meta.estimatedInputTokens).toBeGreaterThan(2_600);
    expect(meta.estimatedInputTokens).toBeLessThan(3_000);
    expect(meta.uploadedFileIds).toEqual([]);
  });

  it("aliases and unknown ids use the shared pool", async () => {
    expect((await fix({ ...chat(), model: "subq-savant-latest" })).meta.pool).toBe("shared");
    expect((await fix({ ...chat(), model: "subq-savant-9" })).meta.pool).toBe("shared");
  });

  it("decisions bodies pass through untouched with the snap pool", async () => {
    const body = { model: "subq-snap-1.3", state: "s", questions: {} };
    const res = await applyGuards("https://api.subq.ai/v1/systemone", body, makeCtx({ strict: true }).ctx);
    expect(res.body).toBe(body);
    expect(res.meta.pool).toBe("snap");
    const latest = await applyGuards("/v1/systemone", { ...body, model: "subq-snap-latest" }, makeCtx().ctx);
    expect(latest.meta.pool).toBe("shared");
  });

  it("files, models and conversation items take no pool and are untouched", async () => {
    for (const p of ["/v1/files", "/v1/models", "/v1/conversations/conv_1/items"]) {
      const body = { temperature: 0.5 };
      const res = await applyGuards(p, body, makeCtx({ strict: true }).ctx);
      expect(res.body).toBe(body);
      expect(res.meta.pool).toBeNull();
    }
  });

  it("conversation create/update metadata gets the metadata guard, no pool", async () => {
    const c = makeCtx();
    const res = await applyGuards("/v1/conversations/conv_1", { metadata: { a: { b: 1 } } }, c.ctx);
    expect(res.body.metadata).toEqual({ a: '{"b":1}' });
    expect(res.meta.pool).toBeNull();
    expect(codes(c.warnings)).toEqual(["metadata_shape"]);
  });

  it("matches full URLs with query strings", async () => {
    const c = makeCtx();
    await applyGuards("https://api.subq.ai/v1/chat/completions?x=1", chat({ temperature: 0 }), c.ctx);
    expect(codes(c.warnings)).toEqual(["temperature_not_1"]);
  });
});

describe("metadata_shape limits (always throw when it can't fit)", () => {
  it("more than 16 keys", async () => {
    const metadata = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, "v"]));
    const err = await applyGuards(CHAT, chat({ metadata }), makeCtx().ctx).catch((e: unknown) => e);
    expect((err as SubqGuardError).code).toBe("metadata_shape");
  });

  it("a key over 64 or a value over 512 characters", async () => {
    for (const metadata of [{ ["k".repeat(65)]: "v" }, { k: "v".repeat(513) }, { k: { long: "v".repeat(600) } }]) {
      const err = await applyGuards(CHAT, chat({ metadata }), makeCtx().ctx).catch((e: unknown) => e);
      expect((err as SubqGuardError).code).toBe("metadata_shape");
    }
  });

  it("null or {} metadata is fine; numbers and booleans become strings silently", async () => {
    expect((await fix(chat({ metadata: null }))).warnings).toEqual([]);
    expect((await fix(chat({ metadata: {} }))).warnings).toEqual([]);
    const { body, warnings } = await fix(chat({ metadata: { n: 1, b: true } }));
    expect(body.metadata).toEqual({ n: "1", b: "true" });
    expect(warnings).toEqual([]);
  });

  it("an array as metadata throws", async () => {
    const err = await applyGuards(CHAT, chat({ metadata: ["a"] }), makeCtx().ctx).catch((e: unknown) => e);
    expect((err as SubqGuardError).code).toBe("metadata_shape");
  });
});

describe("strict_schema on Chat", () => {
  it("fixes response_format json_schema even without strict: true", async () => {
    const { body, warnings } = await fix(
      chat({ response_format: { type: "json_schema", json_schema: { name: "x", schema: { type: "object", properties: { a: { type: "string" } } } } } }),
    );
    expect((body.response_format as { json_schema: { schema: unknown } }).json_schema.schema).toEqual({
      type: "object",
      properties: { a: { type: ["string", "null"] } },
      required: ["a"],
      additionalProperties: false,
    });
    expect(codes(warnings)).toEqual(["strict_schema"]);
  });

  it("an already-strict schema is not reported", async () => {
    const schema = { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false };
    const { warnings } = await fix(chat({ response_format: { type: "json_schema", json_schema: { name: "x", strict: true, schema } } }));
    expect(warnings).toEqual([]);
  });

  it("non-strict tools are left alone", async () => {
    const tools = [{ type: "function", function: { name: "f", parameters: { type: "object", properties: { a: { type: "string" } } } } }];
    const { body, warnings } = await fix(chat({ tools }));
    expect(body.tools).toEqual(tools);
    expect(warnings).toEqual([]);
  });

  it("a non-object root always throws", async () => {
    for (const strict of [false, true]) {
      const err = await applyGuards(
        CHAT,
        chat({ response_format: { type: "json_schema", json_schema: { name: "x", schema: { type: "array", items: { type: "string" } } } } }),
        makeCtx({ strict }).ctx,
      ).catch((e: unknown) => e);
      expect((err as SubqGuardError).code).toBe("strict_schema");
    }
  });
});

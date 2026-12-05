import { describe, expect, it, vi } from "vitest";
import { applyGuards } from "../../src/guards";
import { SubqGuardError, SubqPayloadTooLargeError } from "../../src/errors";
import type { GuardContext, SubqWarning, UploadRequest } from "../../src/types";
import { bytesToBase64 } from "../../src/util/base64";

const RESP = "/v1/responses";
const MODEL = "subq-savant-1.4";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 2, 0, 0, 0, 3, 8, 2, 0, 0, 0, 0]); // 30 bytes: base64 without padding, so it can be extended
const PDF = new TextEncoder().encode("%PDF-1.7\n%âã\n1 0 obj\n<<>>\nendobj\n");

function makeCtx(over: Partial<GuardContext> = {}) {
  const warnings: SubqWarning[] = [];
  const uploads: UploadRequest[] = [];
  const ctx: GuardContext = {
    strict: false,
    warn: (w) => warnings.push(w),
    fetchRemoteImages: false,
    autoUploadFiles: true,
    uploadInlineDocuments: false,
    upload: vi.fn(async (f: UploadRequest) => {
      uploads.push(f);
      return `file_up${uploads.length}`;
    }),
    baseFetch: vi.fn(async () => {
      throw new Error("network is not allowed in unit tests");
    }) as unknown as typeof fetch,
    ...over,
  };
  return { ctx, warnings, uploads };
}

function req(extra: Record<string, unknown> = {}, content?: unknown[]) {
  return {
    model: MODEL,
    input: content ? [{ role: "user", content }] : "hi",
    ...extra,
  };
}

async function fix(body: Record<string, unknown>, over: Partial<GuardContext> = {}) {
  const c = makeCtx(over);
  const res = await applyGuards(RESP, body, c.ctx);
  return { ...res, ...c };
}

async function fail(body: Record<string, unknown>, over: Partial<GuardContext> = {}) {
  const c = makeCtx(over);
  const err = await applyGuards(RESP, body, c.ctx).then(
    () => undefined,
    (e: unknown) => e,
  );
  return { err: err as SubqGuardError | undefined, ...c };
}

const codes = (ws: SubqWarning[]) => ws.map((w) => w.code);
const parts = (b: Record<string, unknown>) => (b.input as Array<{ content: unknown[] }>)[0]!.content;

describe("responses guards: fixable rows", () => {
  const cases: Array<{ code: string; body: Record<string, unknown>; check: (b: Record<string, unknown>) => void }> = [
    {
      code: "temperature_ignored",
      body: req({ temperature: 0.3 }),
      check: (b) => expect(b).not.toHaveProperty("temperature"),
    },
    {
      code: "effort_none",
      body: req({ reasoning: { effort: "none", summary: "auto" } }),
      check: (b) => expect(b.reasoning).toEqual({ effort: "low", summary: "auto" }),
    },
    {
      code: "min_output_tokens",
      body: req({ max_output_tokens: 8 }),
      check: (b) => expect(b.max_output_tokens).toBe(16),
    },
    {
      code: "tool_choice_forced",
      body: req({ tools: [{ type: "function", name: "f" }], tool_choice: { type: "function", name: "f" } }),
      check: (b) => expect(b.tool_choice).toBe("auto"),
    },
    {
      code: "metadata_shape",
      body: req({ metadata: { a: { deep: true }, b: null } }),
      check: (b) => expect(b.metadata).toEqual({ a: '{"deep":true}' }),
    },
    {
      code: "strict_schema",
      body: req({ text: { format: { type: "json_schema", name: "x", strict: true, schema: { type: "object", properties: { a: { type: "string" } } } } } }),
      check: (b) =>
        expect((b.text as { format: { schema: unknown } }).format.schema).toEqual({
          type: "object",
          properties: { a: { type: ["string", "null"] } },
          required: ["a"],
          additionalProperties: false,
        }),
    },
  ];

  for (const c of cases) {
    it(`${c.code}: fix mode rewrites the body and warns`, async () => {
      const original = structuredClone(c.body);
      const { body, warnings } = await fix(c.body);
      c.check(body);
      // min_output_tokens also trips the warn-only low_max_tokens.
      expect(codes(warnings).filter((x) => x !== "low_max_tokens")).toEqual([c.code]);
      expect(c.body).toEqual(original);
    });
    it(`${c.code}: strict mode throws SubqGuardError with the code`, async () => {
      const { err } = await fail(c.body, { strict: true });
      expect(err).toBeInstanceOf(SubqGuardError);
      expect(err!.code).toBe(c.code);
      expect(err!.endpoint).toBe("responses");
    });
  }

  it("temperature_ignored is info level", async () => {
    const { warnings } = await fix(req({ temperature: 0 }));
    expect(warnings[0]!.level).toBe("info");
  });

  it("reasoning.enabled false is effort_none too", async () => {
    const { body, warnings } = await fix(req({ reasoning: { enabled: false } }));
    expect(body.reasoning).toEqual({ effort: "low" });
    expect(codes(warnings)).toEqual(["effort_none"]);
  });

  it("tool_choice 'required' is forced", async () => {
    const { body } = await fix(req({ tool_choice: "required" }));
    expect(body.tool_choice).toBe("auto");
  });

  it("strict flat function tools get strict schemas", async () => {
    const { body, warnings } = await fix(
      req({ tools: [{ type: "function", name: "f", strict: true, parameters: { type: "object", properties: { q: { type: "string" } } } }] }),
    );
    expect((body.tools as Array<{ parameters: unknown }>)[0]!.parameters).toEqual({
      type: "object",
      properties: { q: { type: ["string", "null"] } },
      required: ["q"],
      additionalProperties: false,
    });
    expect(codes(warnings)).toEqual(["strict_schema"]);
  });
});

describe("responses guards: warn-only and always-throw rows", () => {
  it("low_max_tokens: fix mode warns and keeps the value", async () => {
    const { body, warnings } = await fix(req({ max_output_tokens: 2000 }));
    expect(body.max_output_tokens).toBe(2000);
    expect(codes(warnings)).toEqual(["low_max_tokens"]);
  });

  it("low_max_tokens: strict mode still only warns", async () => {
    const { err, warnings } = await fail(req({ max_output_tokens: 2000 }), { strict: true });
    expect(err).toBeUndefined();
    expect(codes(warnings)).toEqual(["low_max_tokens"]);
  });

  for (const strict of [false, true]) {
    const mode = strict ? "strict" : "fix";
    it(`conversation_and_previous always throws (${mode} mode)`, async () => {
      const { err } = await fail(req({ conversation: "conv_1", previous_response_id: "resp_1" }), { strict });
      expect(err!.code).toBe("conversation_and_previous");
    });
    it(`wrong_endpoint_model always throws (${mode} mode)`, async () => {
      const { err } = await fail({ ...req(), model: "subq-snap-1.3" }, { strict });
      expect(err!.code).toBe("wrong_endpoint_model");
    });
    it(`retired_model always throws (${mode} mode)`, async () => {
      const { err } = await fail({ ...req(), model: "subq-1p2-medium" }, { strict });
      expect(err!.code).toBe("retired_model");
      expect(err!.message).toContain("subq-savant-1.4");
    });
  }

  it("undocumented Responses parameters pass through untouched", async () => {
    const extra = {
      store: false,
      include: ["reasoning.encrypted_content"],
      parallel_tool_calls: true,
      top_p: 0.9,
      truncation: "auto",
      user: "u1",
      background: false,
      service_tier: "auto",
      prompt_cache_key: "k",
      reasoning: { effort: "high", summary: "auto" },
      text: { verbosity: "low" },
      max_output_tokens: 32_000,
      instructions: "be brief",
      previous_response_id: "resp_1",
    };
    const { body, warnings } = await fix(req(extra), { strict: true });
    expect(body).toEqual(req(extra));
    expect(warnings).toEqual([]);
  });
});

describe("responses guards: auto-upload (inline_file, inline_image, part_type_mismatch)", () => {
  const pdfB64 = bytesToBase64(PDF);
  const pngB64 = bytesToBase64(PNG);

  it("inline_file: fix mode uploads and swaps in the file_id", async () => {
    const { body, warnings, uploads, meta } = await fix(
      req({}, [
        { type: "input_text", text: "summarize" },
        { type: "input_file", filename: "report.pdf", file_data: `data:application/pdf;base64,${pdfB64}` },
      ]),
    );
    expect(parts(body)[1]).toEqual({ type: "input_file", file_id: "file_up1" });
    expect(uploads[0]).toEqual({ bytes: PDF, filename: "report.pdf", mimeType: "application/pdf" });
    expect(codes(warnings)).toEqual(["inline_file"]);
    expect(warnings[0]!.to).toEqual(["file_up1"]);
    expect(meta.uploadedFileIds).toEqual(["file_up1"]);
    expect(meta.imagesSent).toBe(false);
  });

  it("inline_file: strict mode throws and uploads nothing", async () => {
    const { err, uploads } = await fail(req({}, [{ type: "input_file", filename: "r.pdf", file_data: pdfB64 }]), { strict: true });
    expect(err!.code).toBe("inline_file");
    expect(uploads).toEqual([]);
  });

  it("inline_file: autoUploadFiles false throws SubqGuardError", async () => {
    const { err, uploads } = await fail(req({}, [{ type: "input_file", filename: "r.pdf", file_data: pdfB64 }]), { autoUploadFiles: false });
    expect(err).toBeInstanceOf(SubqGuardError);
    expect(err!.code).toBe("inline_file");
    expect(err!.message).toContain("autoUploadFiles");
    expect(uploads).toEqual([]);
  });

  it("inline_image: fix mode uploads a data-URI image and keeps detail", async () => {
    const { body, warnings, uploads, meta } = await fix(req({}, [{ type: "input_image", detail: "high", image_url: `data:image/png;base64,${pngB64}` }]));
    expect(parts(body)[0]).toEqual({ type: "input_image", file_id: "file_up1", detail: "high" });
    expect(uploads[0]!.filename).toBe("image.png");
    expect(uploads[0]!.mimeType).toBe("image/png");
    expect(codes(warnings)).toEqual(["inline_image"]);
    expect(meta.imagesSent).toBe(true);
  });

  it("inline_image: strict mode throws", async () => {
    const { err } = await fail(req({}, [{ type: "input_image", image_url: `data:image/png;base64,${pngB64}` }]), { strict: true });
    expect(err!.code).toBe("inline_image");
  });

  it("part_type_mismatch: fix mode sends an image in input_file as input_image", async () => {
    const { body, warnings, uploads, meta } = await fix(req({}, [{ type: "input_file", filename: "shot.png", file_data: pngB64 }]));
    expect(parts(body)[0]).toEqual({ type: "input_image", file_id: "file_up1" });
    expect(uploads[0]!.mimeType).toBe("image/png");
    expect(codes(warnings)).toEqual(["part_type_mismatch", "inline_file"]);
    expect(meta.imagesSent).toBe(true);
  });

  it("part_type_mismatch: a PDF in input_image becomes input_file", async () => {
    const { body, warnings } = await fix(req({}, [{ type: "input_image", detail: "auto", image_url: `data:application/pdf;base64,${pdfB64}` }]));
    expect(parts(body)[0]).toEqual({ type: "input_file", file_id: "file_up1" });
    expect(codes(warnings)).toEqual(["part_type_mismatch", "inline_image"]);
  });

  it("part_type_mismatch: strict mode throws with that code", async () => {
    const { err } = await fail(req({}, [{ type: "input_file", file_data: pngB64 }]), { strict: true });
    expect(err!.code).toBe("part_type_mismatch");
  });

  it("checks sizes before uploading: an image over 10 MiB throws SubqPayloadTooLargeError", async () => {
    const big = pngB64 + "A".repeat(Math.ceil((10 * 1024 * 1024 * 4) / 3) + 100);
    const c = makeCtx();
    const err = await applyGuards(RESP, req({}, [{ type: "input_image", image_url: `data:image/png;base64,${big}` }]), c.ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubqPayloadTooLargeError);
    expect((err as SubqPayloadTooLargeError).code).toBe("inline_image");
    expect(c.uploads).toEqual([]);
  });

  it("uploads every inline part and reports all ids in one warning per code", async () => {
    const { body, warnings, uploads } = await fix({
      model: MODEL,
      input: [
        { role: "user", content: [{ type: "input_file", filename: "a.pdf", file_data: pdfB64 }] },
        { type: "message", role: "user", content: [{ type: "input_file", filename: "b.pdf", file_data: pdfB64 }] },
      ],
    });
    expect(uploads).toHaveLength(2);
    expect((body.input as Array<{ content: unknown[] }>)[1]!.content[0]).toEqual({ type: "input_file", file_id: "file_up2" });
    expect(warnings.filter((w) => w.code === "inline_file")[0]!.to).toEqual(["file_up1", "file_up2"]);
  });

  it("flat input items (the docs' main shape) are uploaded too", async () => {
    const { body, warnings, uploads, meta } = await fix({
      model: MODEL,
      input: [
        { type: "input_file", filename: "a.pdf", file_data: `data:application/pdf;base64,${pdfB64}` },
        { type: "input_file", filename: "shot.png", file_data: pngB64 },
        { role: "user", content: "summarize" },
      ],
    });
    expect(uploads).toHaveLength(2);
    const input = body.input as unknown[];
    expect(input[0]).toEqual({ type: "input_file", file_id: "file_up1" });
    expect(input[1]).toEqual({ type: "input_image", file_id: "file_up2" });
    expect(codes(warnings)).toEqual(["part_type_mismatch", "inline_file"]);
    expect(warnings.find((w) => w.code === "inline_file")!.to).toEqual(["file_up1", "file_up2"]);
    expect(meta.imagesSent).toBe(true);
    expect(meta.uploadedFileIds).toEqual(["file_up1", "file_up2"]);
  });

  it("a flat inline file in strict mode throws instead of being sent raw", async () => {
    const { err, uploads } = await fail({ model: MODEL, input: [{ type: "input_file", filename: "r.pdf", file_data: pdfB64 }] }, { strict: true });
    expect(err!.code).toBe("inline_file");
    expect(uploads).toEqual([]);
  });

  it("file_id parts and plain string input are left alone", async () => {
    const body = req({}, [{ type: "input_file", file_id: "file_1" }, { type: "input_image", file_id: "file_2", detail: "auto" }]);
    const res = await fix(body);
    expect(res.body).toEqual(body);
    expect(res.warnings).toEqual([]);
    expect(res.meta.imagesSent).toBe(true);
  });

  it("passes the caller's signal to the upload", async () => {
    const signal = new AbortController().signal;
    const c = makeCtx({ signal });
    await applyGuards(RESP, req({}, [{ type: "input_file", filename: "r.pdf", file_data: pdfB64 }]), c.ctx);
    expect(c.ctx.upload).toHaveBeenCalledWith(expect.objectContaining({ filename: "r.pdf" }), signal);
  });
});

describe("responses guards: remote images", () => {
  const url = "https://example.test/cat.png";

  it("without fetchRemoteImages an http(s) image_url throws with a hint", async () => {
    const { err } = await fail(req({}, [{ type: "input_image", image_url: url }]));
    expect(err!.code).toBe("remote_image_url");
    expect(err!.message).toContain("fetchRemoteImages");
  });

  it("with fetchRemoteImages it downloads, then uploads", async () => {
    const baseFetch = vi.fn(async () => new Response(PNG, { headers: { "content-type": "image/png" } })) as unknown as typeof fetch;
    const { body, uploads, warnings } = await fix(req({}, [{ type: "input_image", image_url: url, detail: "low" }]), { fetchRemoteImages: true, baseFetch });
    expect(baseFetch).toHaveBeenCalledTimes(1);
    expect(uploads[0]!.bytes).toEqual(PNG);
    expect(parts(body)[0]).toEqual({ type: "input_image", file_id: "file_up1", detail: "low" });
    expect(codes(warnings)).toEqual(["inline_image"]);
  });

  it("strict mode throws before downloading", async () => {
    const baseFetch = vi.fn() as unknown as typeof fetch;
    const { err } = await fail(req({}, [{ type: "input_image", image_url: url }]), { strict: true, fetchRemoteImages: true, baseFetch });
    expect(err!.code).toBe("inline_image");
    expect(baseFetch).not.toHaveBeenCalled();
  });
});

describe("responses guards: meta", () => {
  it("reports pool, stream and max_output_tokens", async () => {
    const { meta } = await fix(req({ stream: true, max_output_tokens: 32_000, instructions: "x".repeat(400) }));
    expect(meta).toMatchObject({ model: MODEL, pool: "savant", stream: true, maxOutputTokens: 32_000, imagesSent: false, uploadedFileIds: [] });
    expect(meta.estimatedInputTokens).toBeGreaterThan(100);
  });

  it("the fixed max_output_tokens is what meta reports", async () => {
    const { meta } = await fix(req({ max_output_tokens: 1 }));
    expect(meta.maxOutputTokens).toBe(16);
  });

  it("GET-style paths under /responses/{id} are not guarded", async () => {
    const body = { temperature: 0.1 };
    const res = await applyGuards("/v1/responses/resp_1", body, makeCtx({ strict: true }).ctx);
    expect(res.body).toBe(body);
    expect(res.meta.pool).toBeNull();
  });
});

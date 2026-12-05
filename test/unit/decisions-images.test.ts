import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDecisions,
  q,
  SubqGuardError,
  SubqPayloadTooLargeError,
  SubqValidationError,
  type SubqImageInput,
  type SubqWarning,
} from "../../src/decisions";
import { bytesToBase64 } from "../../src/util/base64";

const KEY = "sk-test-not-a-real-key-000000";
const MiB = 1024 * 1024;

/** A PNG signature + IHDR header with the given size (enough for sniffing and dimensions). */
function png(width: number, height: number, totalBytes = 33): Uint8Array {
  const b = new Uint8Array(Math.max(totalBytes, 33));
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const dv = new DataView(b.buffer);
  dv.setUint32(16, width);
  dv.setUint32(20, height);
  return b;
}

/** A JPEG SOI + SOF0 header. */
function jpeg(width: number, height: number): Uint8Array {
  const b = new Uint8Array(32);
  b.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08]);
  const dv = new DataView(b.buffer);
  dv.setUint16(7, height);
  dv.setUint16(9, width);
  return b;
}

/** A WebP RIFF header with a VP8X chunk. */
function webp(width: number, height: number): Uint8Array {
  const b = new Uint8Array(40);
  const ascii = (s: string, at: number) => [...s].forEach((c, i) => (b[at + i] = c.charCodeAt(0)));
  ascii("RIFF", 0);
  ascii("WEBP", 8);
  ascii("VP8X", 12);
  const w = width - 1;
  const h = height - 1;
  b.set([w & 0xff, (w >> 8) & 0xff, (w >> 16) & 0xff, h & 0xff, (h >> 8) & 0xff, (h >> 16) & 0xff], 24);
  return b;
}

const ANSWERS = { model: "subq-snap-1.3", answers: { a: { type: "noul", noul: 0.5 } }, usage: { input_tokens: 1000, output_tokens: 0 } };

interface Sent {
  url: string;
  body: any;
}

/** Fetch mock: /systemone answers with ANSWERS; any other URL is served from `files`. */
function setup(files: Record<string, Response> = {}) {
  const sent: Sent[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/systemone")) {
      sent.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify(ANSWERS), { status: 200, headers: { "x-request-id": "req_img" } });
    }
    const file = files[url];
    if (!file) return new Response("not found", { status: 404 });
    return file;
  }) as unknown as typeof fetch;
  return { fetchMock, sent };
}

async function send(images: SubqImageInput[], opts: Parameters<typeof createDecisions>[0] = {}, files: Record<string, Response> = {}) {
  const { fetchMock, sent } = setup(files);
  const warnings: SubqWarning[] = [];
  const snap = createDecisions({ apiKey: KEY, fetch: fetchMock, onWarning: (w) => warnings.push(w), ...opts });
  const result = await snap.decide({ state: "Look at the photo.", questions: { a: q.yesNo("Is there a keyboard?") }, images }).then(
    (r) => ({ ok: r, err: undefined }),
    (e: unknown) => ({ ok: undefined, err: e }),
  );
  return { ...result, sent, warnings };
}

beforeEach(() => {
  vi.stubEnv("SUBQ_API_KEY", "");
  vi.stubEnv("SUBQUADRATIC_API_KEY", "");
});
afterEach(() => vi.unstubAllEnvs());

describe("image inputs", () => {
  it("accepts Uint8Array, ArrayBuffer, Blob, {base64}, data URIs; detects the type from magic bytes", async () => {
    const p = png(10, 10);
    const j = jpeg(20, 10);
    const w = webp(30, 10);
    const r = await send([
      p,
      j.buffer as ArrayBuffer,
      new Blob([w as BlobPart]),
      { base64: bytesToBase64(p), mediaType: "image/png" },
      `data:image/jpeg;base64,${bytesToBase64(j)}`,
    ]);
    expect(r.err).toBeUndefined();
    expect(r.sent[0]!.body.images).toEqual([
      { mediaType: "image/png", base64: bytesToBase64(p) },
      { mediaType: "image/jpeg", base64: bytesToBase64(j) },
      { mediaType: "image/webp", base64: bytesToBase64(w) },
      { mediaType: "image/png", base64: bytesToBase64(p) },
      { mediaType: "image/jpeg", base64: bytesToBase64(j) },
    ]);
    expect(r.warnings).toEqual([]);
  });

  it("strips a data: prefix and whitespace inside { base64 }", async () => {
    const p = png(4, 4);
    const b64 = bytesToBase64(p);
    const wrapped = `data:image/png;base64,${b64.slice(0, 10)}\n${b64.slice(10)}`;
    const r = await send([{ base64: wrapped }]);
    expect(r.err).toBeUndefined();
    expect(r.sent[0]!.body.images[0]).toEqual({ mediaType: "image/png", base64: b64 });
  });

  it("fixes a wrong declared mediaType with one warning", async () => {
    const p = png(4, 4);
    const r = await send([new Blob([p as BlobPart], { type: "image/jpeg" }), { base64: bytesToBase64(p), mediaType: "image/webp" }]);
    expect(r.err).toBeUndefined();
    expect(r.sent[0]!.body.images.map((i: { mediaType: string }) => i.mediaType)).toEqual(["image/png", "image/png"]);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatchObject({ code: "image_media_type_fixed", param: "images/0", from: "image/jpeg", to: "image/png" });
  });

  it("treats image/jpg and octet-stream as harmless", async () => {
    const r = await send([{ base64: bytesToBase64(jpeg(2, 2)), mediaType: "image/jpg" }, new Blob([png(2, 2) as BlobPart], { type: "application/octet-stream" })]);
    expect(r.err).toBeUndefined();
    expect(r.warnings).toEqual([]);
  });

  it("throws SubqGuardError for a wrong mediaType in strict mode", async () => {
    const r = await send([{ base64: bytesToBase64(png(4, 4)), mediaType: "image/jpeg" }], { strict: true });
    expect(r.err).toBeInstanceOf(SubqGuardError);
    expect((r.err as SubqGuardError).code).toBe("image_media_type_mismatch");
    expect(r.sent).toHaveLength(0);
  });

  it("rejects bytes that are not PNG, JPEG or WebP, and bad base64", async () => {
    for (const bad of [new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]), { base64: "%%%not base64%%%" }, { base64: "" }, "data:image/png,rawtext"]) {
      const r = await send([bad as SubqImageInput]);
      expect(r.err).toBeInstanceOf(SubqValidationError);
      expect(r.sent).toHaveLength(0);
    }
  });

  it("with validate: false, trusts a declared Snap type for unknown bytes", async () => {
    const r = await send([{ base64: bytesToBase64(new Uint8Array([1, 2, 3])), mediaType: "image/png" }], { validate: false });
    expect(r.err).toBeUndefined();
    expect(r.sent[0]!.body.images[0].mediaType).toBe("image/png");
  });

  it("rejects strings that aren't data URIs or https URLs", async () => {
    for (const s of ["iVBORw0KGgo=", "http://example.test/a.png", "ftp://example.test/a.png"]) {
      const r = await send([s]);
      expect(r.err).toBeInstanceOf(SubqValidationError);
    }
  });
});

describe("remote images", () => {
  const URL_OK = "https://images.example.test/keyboard.png";

  it("refuses https URLs unless fetchRemoteImages is on", async () => {
    const r = await send([URL_OK]);
    expect(r.err).toBeInstanceOf(SubqValidationError);
    expect((r.err as Error).message).toMatch(/fetchRemoteImages/);
  });

  it("downloads https images with fetchRemoteImages and fixes the Content-Type", async () => {
    const p = png(8, 8);
    const r = await send([URL_OK], { fetchRemoteImages: true }, {
      [URL_OK]: new Response(p as BodyInit, { status: 200, headers: { "content-type": "image/jpeg" } }),
    });
    expect(r.err).toBeUndefined();
    expect(r.sent[0]!.body.images[0]).toEqual({ mediaType: "image/png", base64: bytesToBase64(p) });
    expect(r.warnings.map((w) => w.code)).toEqual(["image_media_type_fixed"]);
  });

  it("reports a failed download", async () => {
    const r = await send(["https://images.example.test/missing.png"], { fetchRemoteImages: true });
    expect(r.err).toBeInstanceOf(SubqValidationError);
    expect((r.err as SubqValidationError).code).toBe("image_fetch_failed");
  });

  it("refuses a download whose Content-Length is over 4 MiB", async () => {
    const r = await send([URL_OK], { fetchRemoteImages: true }, {
      [URL_OK]: new Response(png(8, 8) as BodyInit, { headers: { "content-type": "image/png", "content-length": String(5 * MiB) } }),
    });
    expect(r.err).toBeInstanceOf(SubqPayloadTooLargeError);
  });
});

describe("remote images: download safety", () => {
  const URL_OK = "https://images.example.test/keyboard.png";

  it("stops reading a chunked body at the per-image limit", async () => {
    let sent = 0;
    const big = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent++ > 64) c.close();
        else c.enqueue(new Uint8Array(MiB));
      },
    });
    const r = await send([URL_OK], { fetchRemoteImages: true }, { [URL_OK]: new Response(big, { headers: { "content-type": "image/png" } }) });
    expect(r.err).toBeInstanceOf(SubqPayloadTooLargeError);
    expect(sent).toBeLessThan(10);
  });

  it("refuses a non-image content type without reading it", async () => {
    const r = await send([URL_OK], { fetchRemoteImages: true }, {
      [URL_OK]: new Response("<html></html>", { headers: { "content-type": "text/html" } }),
    });
    expect(r.err).toBeInstanceOf(SubqValidationError);
    expect((r.err as Error).message).toContain("text/html");
  });

  it("refuses a redirect from https to http", async () => {
    const r = await send([URL_OK], { fetchRemoteImages: true }, {
      [URL_OK]: new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } }),
    });
    expect(r.err).toBeInstanceOf(SubqValidationError);
    expect((r.err as Error).message).toContain("only https");
  });
});

describe("image limits, warnings and cost", () => {
  it("rejects an image over 4 MiB decoded", async () => {
    const r = await send([png(100, 100, 4 * MiB + 1)]);
    expect(r.err).toBeInstanceOf(SubqPayloadTooLargeError);
    expect((r.err as SubqPayloadTooLargeError).param).toBe("images/0");
    expect(r.sent).toHaveLength(0);
  });

  it("accepts exactly 4 MiB, rejects more than 8 MiB in total", async () => {
    expect((await send([png(100, 100, 4 * MiB)])).err).toBeUndefined();
    const r = await send([png(10, 10, 3 * MiB), png(10, 10, 3 * MiB), png(10, 10, 3 * MiB)]);
    expect(r.err).toBeInstanceOf(SubqPayloadTooLargeError);
    expect((r.err as SubqPayloadTooLargeError).param).toBe("images");
  });

  it("rejects a request body over 13 MiB", async () => {
    const { fetchMock, sent } = setup();
    const snap = createDecisions({ apiKey: KEY, fetch: fetchMock });
    const err = await snap.decide({ state: "x".repeat(13 * MiB + 1), questions: { a: q.yesNo("?") } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubqPayloadTooLargeError);
    expect(sent).toHaveLength(0);
  });

  it("allows 16 images on 1.3 and 1.2 (live-tested), but only 4 on 1.1", async () => {
    const sixteen = Array.from({ length: 16 }, () => png(4, 4));
    expect((await send(sixteen)).err).toBeUndefined();
    expect((await send(sixteen, { model: "subq-snap-1.2" })).err).toBeUndefined();
    const old = await send(sixteen.slice(0, 5), { model: "subq-snap-1.1" });
    expect(old.err).toBeInstanceOf(SubqValidationError);
    expect((await send(sixteen.slice(0, 4), { model: "subq-snap-1.1" })).err).toBeUndefined();
  });

  it("warns once above about 1.6 megapixels, reading the size from the header", async () => {
    const small = await send([png(1200, 1200)]); // 1.44 MP
    expect(small.warnings).toEqual([]);
    const big = await send([jpeg(2000, 1000), webp(4000, 3000)]);
    expect(big.err).toBeUndefined();
    expect(big.warnings).toHaveLength(1);
    expect(big.warnings[0]!.code).toBe("image_large");
    expect(big.warnings[0]!.message).toMatch(/66 to about 1,600 input tokens/);
    expect(big.warnings[0]!.message).toMatch(/downscal/);
  });

  it("returns an approximate cost range when images were sent", async () => {
    const r = await send([png(4, 4)]);
    expect(r.ok!.cost.approximate).toBe(true);
    expect(r.ok!.cost.range).toEqual({ min: (1000 * 0.04) / 1e6, max: (1000 * 0.08) / 1e6 });
    expect(r.ok!.requestId).toBe("req_img");
  });
});

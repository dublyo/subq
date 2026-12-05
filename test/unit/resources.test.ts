// files, conversations and models through a mocked fetch. Never touches the network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSubq,
  SubqFileError,
  SubqNotFoundError,
  SubqPayloadTooLargeError,
  SubqPermissionError,
  SubqValidationError,
} from "../../src/index";

const KEY = "sk-test-not-a-real-key-000000";
const BASE = "https://api.subq.test/v1";

interface Call {
  url: URL;
  method: string;
  headers: Headers;
  body: unknown;
}
type Handler = (call: Call) => Response | Promise<Response>;

function mockFetch(handlers: Handler[]) {
  const calls: Call[] = [];
  const queue = [...handlers];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    // openai probes FormData support with fetch("data:,") before multipart uploads.
    if (href.startsWith("data:")) return new Response("");
    const raw = init?.body;
    const body = typeof raw === "string" ? JSON.parse(raw) : raw;
    const call: Call = { url: new URL(href), method: (init?.method ?? "GET").toUpperCase(), headers: new Headers(init?.headers), body };
    calls.push(call);
    const h = queue.shift();
    if (!h) throw new Error(`unexpected request ${call.method} ${href}`);
    return h(call);
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const fileObj = (id: string, status = "processed", extra: Record<string, unknown> = {}) => ({
  id,
  object: "file",
  bytes: 5,
  created_at: 1,
  expires_at: null,
  filename: "notes.txt",
  purpose: "assistants",
  status,
  ...extra,
});

const page = <T>(data: T[], hasMore: boolean) => ({
  object: "list",
  data,
  first_id: (data[0] as { id?: string } | undefined)?.id ?? null,
  last_id: (data[data.length - 1] as { id?: string } | undefined)?.id ?? null,
  has_more: hasMore,
});

const client = (fetchFn: typeof fetch) => createSubq({ apiKey: KEY, baseURL: BASE, fetch: fetchFn, onWarning: () => {}, maxRetries: 0 });

beforeEach(() => {
  vi.stubEnv("SUBQ_API_KEY", "");
});
afterEach(() => vi.unstubAllEnvs());

describe("files", () => {
  it("uploads multipart with purpose=assistants and waits until processed", async () => {
    const { fetch, calls } = mockFetch([() => json(fileObj("file_1", "uploaded")), () => json(fileObj("file_1", "processed"))]);
    const file = await client(fetch).files.upload(new TextEncoder().encode("hello"), { filename: "notes.txt" });
    expect(file.id).toBe("file_1");
    expect(file.status).toBe("processed");

    const [post, poll] = calls;
    expect(post!.method).toBe("POST");
    expect(post!.url.pathname).toBe("/v1/files");
    const form = post!.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get("purpose")).toBe("assistants");
    expect((form.get("file") as File).name).toBe("notes.txt");
    expect(poll!.method).toBe("GET");
    expect(poll!.url.pathname).toBe("/v1/files/file_1");
  });

  it("skips the wait with waitUntilProcessed: false, and takes the name from a File", async () => {
    const { fetch, calls } = mockFetch([() => json(fileObj("file_2", "uploaded"))]);
    const file = await client(fetch).files.upload(new File(["%PDF-1.4"], "report.pdf"), { waitUntilProcessed: false });
    expect(file.status).toBe("uploaded");
    expect(calls).toHaveLength(1);
    expect(((calls[0]!.body as FormData).get("file") as File).name).toBe("report.pdf");
  });

  it("needs a filename for raw bytes, and checks the image size limit locally", async () => {
    const { fetch, calls } = mockFetch([]);
    const subq = client(fetch);
    await expect(subq.files.upload(new Uint8Array([1, 2, 3]))).rejects.toBeInstanceOf(SubqValidationError);

    const png = new Uint8Array(10 * 1024 * 1024 + 1);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await expect(subq.files.upload(png, { filename: "big.png" })).rejects.toBeInstanceOf(SubqPayloadTooLargeError);
    expect(calls).toHaveLength(0);
  });

  it("waitUntilProcessed gives up with SubqFileError after the timeout", async () => {
    const { fetch } = mockFetch([() => json(fileObj("file_3", "error"))]);
    const err = await client(fetch)
      .files.waitUntilProcessed("file_3", { timeoutMs: 0 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(SubqFileError);
  });

  it("list passes the query; listAll follows last_id until has_more is false", async () => {
    const { fetch, calls } = mockFetch([
      () => json(page([fileObj("file_a")], false)),
      () => json(page([fileObj("file_a"), fileObj("file_b")], true)),
      () => json(page([fileObj("file_c")], false)),
    ]);
    const subq = client(fetch);
    const first = await subq.files.list({ limit: 5, order: "asc" });
    expect(first.data[0]!.id).toBe("file_a");
    expect(calls[0]!.url.searchParams.get("limit")).toBe("5");
    expect(calls[0]!.url.searchParams.get("order")).toBe("asc");

    const ids: string[] = [];
    for await (const f of subq.files.listAll()) ids.push(f.id);
    expect(ids).toEqual(["file_a", "file_b", "file_c"]);
    expect(calls[1]!.url.searchParams.get("after")).toBeNull();
    expect(calls[2]!.url.searchParams.get("after")).toBe("file_b");
  });

  it("retrieve and delete; a 404 becomes SubqNotFoundError", async () => {
    const { fetch, calls } = mockFetch([
      () => json(fileObj("file_1")),
      () => json({ id: "file_1", object: "file", deleted: true }),
      () => json({ error: { message: "No such File object: file_x", type: "invalid_request_error", code: "not_found" } }, 404),
    ]);
    const subq = client(fetch);
    expect((await subq.files.retrieve("file_1")).id).toBe("file_1");
    expect((await subq.files.delete("file_1")).deleted).toBe(true);
    expect(calls[1]!.method).toBe("DELETE");
    const err = await subq.files.retrieve("file_x").catch((e) => e);
    expect(err).toBeInstanceOf(SubqNotFoundError);
    expect(err.code).toBe("not_found");
    expect(err.endpoint).toBe("files");
  });

  it("deleteAll refuses without confirm: true, then deletes every file", async () => {
    const { fetch, calls } = mockFetch([
      () => json(page([fileObj("file_a"), fileObj("file_b")], false)),
      () => json({ id: "file_a", object: "file", deleted: true }),
      () => json({ id: "file_b", object: "file", deleted: true }),
    ]);
    const subq = client(fetch);
    await expect(subq.files.deleteAll({} as never)).rejects.toBeInstanceOf(SubqValidationError);
    expect(calls).toHaveLength(0);

    const res = await subq.files.deleteAll({ confirm: true });
    expect(res.deleted.sort()).toEqual(["file_a", "file_b"]);
    expect(res.failed).toEqual([]);
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(2);
  });
});

describe("conversations", () => {
  const conv = { id: "conv_1", object: "conversation", created_at: 1, metadata: { team: "a" } };

  it("seed creates a conversation with user text items", async () => {
    const { fetch, calls } = mockFetch([() => json(conv)]);
    const res = await client(fetch).conversations.seed(["First.", "Second."], { metadata: { team: "a" } });
    expect(res.id).toBe("conv_1");
    expect(calls[0]!.url.pathname).toBe("/v1/conversations");
    expect(calls[0]!.body).toEqual({
      items: [
        { role: "user", content: "First." },
        { role: "user", content: "Second." },
      ],
      metadata: { team: "a" },
    });
  });

  it("seed checks the 20-message, text-only limit locally", async () => {
    const { fetch, calls } = mockFetch([]);
    const subq = client(fetch);
    await expect(subq.conversations.seed(Array.from({ length: 21 }, (_, i) => `m${i}`))).rejects.toBeInstanceOf(SubqValidationError);
    await expect(subq.conversations.seed([])).rejects.toBeInstanceOf(SubqValidationError);
    await expect(subq.conversations.seed(["ok", "  "])).rejects.toBeInstanceOf(SubqValidationError);
    await expect(subq.conversations.seed([42 as unknown as string])).rejects.toBeInstanceOf(SubqValidationError);
    expect(calls).toHaveLength(0);
  });

  it("retrieve, update (replaces metadata) and delete", async () => {
    const { fetch, calls } = mockFetch([
      () => json(conv),
      () => json({ ...conv, metadata: {} }),
      () => json({ id: "conv_1", object: "conversation.deleted", deleted: true }),
    ]);
    const subq = client(fetch);
    await subq.conversations.retrieve("conv_1");
    const updated = await subq.conversations.update("conv_1", { metadata: {} });
    expect(updated.metadata).toEqual({});
    expect(calls[1]!.method).toBe("POST");
    expect(calls[1]!.url.pathname).toBe("/v1/conversations/conv_1");
    expect(calls[1]!.body).toEqual({ metadata: {} });
    expect((await subq.conversations.delete("conv_1")).deleted).toBe(true);
    expect(calls[2]!.method).toBe("DELETE");
    await expect(subq.conversations.update("conv_1", {} as never)).rejects.toBeInstanceOf(SubqValidationError);
  });

  it("items: create, list, retrieve, delete use the documented paths", async () => {
    const item = { id: "msg_1", type: "message", role: "user", content: [{ type: "input_text", text: "Hi" }] };
    const { fetch, calls } = mockFetch([
      () => json(page([item], false)),
      () => json(page([item], false)),
      () => json(item),
      () => json(conv),
    ]);
    const subq = client(fetch);
    await subq.conversations.items.create("conv_1", [{ role: "user", content: "Hi" }]);
    expect(calls[0]!.url.pathname).toBe("/v1/conversations/conv_1/items");
    expect(calls[0]!.body).toEqual({ items: [{ role: "user", content: "Hi" }] });

    const listed = await subq.conversations.items.list("conv_1", { limit: 10, after: "msg_0" });
    expect(listed.data[0]!.id).toBe("msg_1");
    expect(calls[1]!.url.searchParams.get("limit")).toBe("10");
    expect(calls[1]!.url.searchParams.get("after")).toBe("msg_0");

    await subq.conversations.items.retrieve("conv_1", "msg_1");
    expect(calls[2]!.url.pathname).toBe("/v1/conversations/conv_1/items/msg_1");
    await subq.conversations.items.delete("conv_1", "msg_1");
    expect(calls[3]!.method).toBe("DELETE");
  });

  it("403 zero_data_retention becomes SubqPermissionError with the code", async () => {
    const { fetch } = mockFetch([
      () => json({ error: { message: "ZDR orgs cannot create conversations", type: "permission_error", code: "zero_data_retention" } }, 403),
    ]);
    const err = await client(fetch).conversations.create().catch((e) => e);
    expect(err).toBeInstanceOf(SubqPermissionError);
    expect(err.code).toBe("zero_data_retention");
    expect(err.endpoint).toBe("conversations");
  });
});

describe("models", () => {
  it("list returns GET /models; check compares with the bundled table", async () => {
    const live = {
      object: "list",
      data: [
        { id: "subq-savant-1.4", object: "model" },
        { id: "subq-snap-1.3", object: "model" },
        { id: "subq-snap-1.2", object: "model" },
        { id: "subq-savant-2.0", object: "model" },
      ],
    };
    const { fetch, calls } = mockFetch([() => json(live), () => json(live)]);
    const subq = client(fetch);
    expect((await subq.models.list()).data).toHaveLength(4);
    expect(calls[0]!.url.pathname).toBe("/v1/models");

    const check = await subq.models.check();
    expect(check.unknown).toEqual(["subq-savant-2.0"]);
    expect(check.retiredStillListed).toEqual(["subq-snap-1.2"]);
    expect(check.missing).toEqual(expect.arrayContaining(["subq-savant-latest", "subq-snap-latest"]));
  });
});

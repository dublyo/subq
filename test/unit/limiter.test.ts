import { describe, expect, it } from "vitest";
import { DEFAULT_SAVANT_INPUT_BUDGET, Limiter } from "../../src/transport/limiter";

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("Limiter", () => {
  it("uses the documented defaults: savant 8, snap 80, shared 4, savant budget 4.5M", () => {
    const l = new Limiter({});
    expect(l.stats("savant").limit).toBe(8);
    expect(l.stats("snap").limit).toBe(80);
    expect(l.stats("shared").limit).toBe(4);
    expect(l.stats("savant").budget).toBe(DEFAULT_SAVANT_INPUT_BUDGET);
    expect(l.stats("snap").budget).toBe(Infinity);
  });

  it("queues past the slot limit and grants in FIFO order on release", async () => {
    const l = new Limiter({ shared: 2 });
    const r1 = await l.acquire("shared", 0);
    const r2 = await l.acquire("shared", 0);
    const order: number[] = [];
    const p3 = l.acquire("shared", 0).then((r) => (order.push(3), r));
    const p4 = l.acquire("shared", 0).then((r) => (order.push(4), r));
    await tick();
    expect(order).toEqual([]);
    expect(l.stats("shared")).toMatchObject({ active: 2, waiting: 2 });
    r1();
    const r3 = await p3;
    expect(order).toEqual([3]);
    r2();
    const r4 = await p4;
    expect(order).toEqual([3, 4]);
    r3();
    r4();
    expect(l.stats("shared")).toMatchObject({ active: 0, waiting: 0 });
  });

  it("release is idempotent", async () => {
    const l = new Limiter({ snap: 1 });
    const r = await l.acquire("snap", 0);
    r();
    r();
    expect(l.stats("snap").active).toBe(0);
    const r2 = await l.acquire("snap", 0);
    const p = l.acquire("snap", 0);
    r(); // a stale release must not free r2's slot
    await tick();
    expect(l.stats("snap")).toMatchObject({ active: 1, waiting: 1 });
    r2();
    (await p)();
  });

  it("pools are independent", async () => {
    const l = new Limiter({ savant: 1, snap: 1 });
    await l.acquire("savant", 0);
    await expect(l.acquire("snap", 0)).resolves.toBeTypeOf("function");
  });

  it("false turns a pool off", async () => {
    const l = new Limiter({ shared: false });
    const releases = await Promise.all(Array.from({ length: 50 }, () => l.acquire("shared", 0)));
    expect(l.stats("shared").active).toBe(50);
    releases.forEach((r) => r());
  });

  it("caps summed estimated input tokens in the savant pool", async () => {
    const l = new Limiter({ savant: 8, savantInputBudget: 1000 });
    const a = await l.acquire("savant", 600);
    let granted = false;
    const pb = l.acquire("savant", 600).then((r) => ((granted = true), r));
    await tick();
    expect(granted).toBe(false);
    expect(l.stats("savant").inFlightInputTokens).toBe(600);
    a();
    const b = await pb;
    expect(granted).toBe(true);
    b();
    expect(l.stats("savant").inFlightInputTokens).toBe(0);
  });

  it("lets one oversized request run when the pool is idle", async () => {
    const l = new Limiter({ savantInputBudget: 1000 });
    const r = await l.acquire("savant", 5_000_000);
    expect(l.stats("savant").active).toBe(1);
    r();
  });

  it("keeps strict FIFO: a big request at the head is not overtaken", async () => {
    const l = new Limiter({ savantInputBudget: 1000 });
    const a = await l.acquire("savant", 500);
    const order: string[] = [];
    const big = l.acquire("savant", 900).then((r) => (order.push("big"), r));
    const small = l.acquire("savant", 100).then((r) => (order.push("small"), r));
    await tick();
    expect(order).toEqual([]); // small would fit, but waits behind big
    a();
    const rb = await big;
    await tick();
    expect(order).toEqual(["big", "small"]);
    rb();
    (await small)();
  });

  it("the input budget does not apply to snap or shared", async () => {
    const l = new Limiter({ savantInputBudget: 10 });
    await l.acquire("snap", 1_000_000);
    await expect(l.acquire("snap", 1_000_000)).resolves.toBeTypeOf("function");
  });

  it("savantInputBudget: false removes the token cap", async () => {
    const l = new Limiter({ savantInputBudget: false });
    await l.acquire("savant", 4_000_000);
    await expect(l.acquire("savant", 4_000_000)).resolves.toBeTypeOf("function");
  });

  it("an abort while waiting rejects with the reason and leaves the queue", async () => {
    const l = new Limiter({ shared: 1 });
    const r = await l.acquire("shared", 0);
    const ac = new AbortController();
    const p = l.acquire("shared", 0, ac.signal);
    await tick();
    expect(l.stats("shared").waiting).toBe(1);
    ac.abort(new Error("stop"));
    await expect(p).rejects.toThrow("stop");
    expect(l.stats("shared").waiting).toBe(0);
    r();
    expect(l.stats("shared").active).toBe(0);
  });

  it("an already-aborted signal rejects at once with an AbortError", async () => {
    const l = new Limiter({});
    const ac = new AbortController();
    ac.abort();
    await expect(l.acquire("savant", 0, ac.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(l.stats("savant").active).toBe(0);
  });

  it("an aborted head waiter unblocks smaller waiters behind it", async () => {
    const l = new Limiter({ savantInputBudget: 1000 });
    const a = await l.acquire("savant", 500);
    const ac = new AbortController();
    const big = l.acquire("savant", 900, ac.signal);
    let smallGranted = false;
    const small = l.acquire("savant", 100).then((r) => ((smallGranted = true), r));
    await tick();
    expect(smallGranted).toBe(false);
    ac.abort();
    await expect(big).rejects.toBeDefined();
    (await small)();
    expect(smallGranted).toBe(true);
    a();
  });
});

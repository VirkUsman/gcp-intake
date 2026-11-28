import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OrderMissingError } from "../../src/store.ts";
import { sampleInput } from "../fakes.ts";
import { startStack, type Stack } from "./stack.ts";

let s: Stack;
beforeAll(async () => {
  s = await startStack();
});
afterAll(async () => {
  await s.close();
});

describe("OrderStore on the Firestore emulator", () => {
  it("creates an order with computed total and pending publish state", async () => {
    const r = await s.store.accept(sampleInput, "store-key-0001");
    expect(r.kind).toBe("created");
    if (r.kind !== "created") return;
    expect(r.order.totalCents).toBe(2100);
    expect(r.order.publishState).toBe("pending");
    expect((await s.store.get(r.order.id))?.customerId).toBe("cust-1");
  });

  it("returns the same order for the same key and body", async () => {
    const a = await s.store.accept(sampleInput, "store-key-0002");
    const b = await s.store.accept(sampleInput, "store-key-0002");
    expect(b.kind).toBe("replay");
    if (a.kind === "conflict" || b.kind === "conflict") throw new Error("unexpected");
    expect(b.order.id).toBe(a.order.id);
  });

  it("reports a conflict for the same key with a different body", async () => {
    await s.store.accept(sampleInput, "store-key-0003");
    const r = await s.store.accept({ ...sampleInput, currency: "USD" }, "store-key-0003");
    expect(r.kind).toBe("conflict");
  });

  it("makes exactly one order when 12 identical requests race", async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, () => s.store.accept(sampleInput, "store-race-0001")),
    );
    const created = results.filter((r) => r.kind === "created");
    expect(created).toHaveLength(1);
    const ids = new Set(results.map((r) => (r.kind === "conflict" ? "x" : r.order.id)));
    expect(ids.size).toBe(1);
  });

  it("different keys make different orders", async () => {
    const a = await s.store.accept(sampleInput, "store-key-0004");
    const b = await s.store.accept(sampleInput, "store-key-0005");
    if (a.kind === "conflict" || b.kind === "conflict") throw new Error("unexpected");
    expect(a.order.id).not.toBe(b.order.id);
  });

  it("get returns null for an unknown id", async () => {
    expect(await s.store.get("missing")).toBeNull();
  });

  it("markPublished flips the state and keeps the message id", async () => {
    const r = await s.store.accept(sampleInput, "store-key-0006");
    if (r.kind !== "created") throw new Error("unexpected");
    await s.store.markPublished(r.order.id, "msg-77");
    const got = await s.store.get(r.order.id);
    expect(got).toMatchObject({ publishState: "published", messageId: "msg-77" });
  });

  it("listPending returns only orders not yet published", async () => {
    const solo = await startStack();
    try {
      const a = await solo.store.accept(sampleInput, "pend-key-00001");
      const b = await solo.store.accept(sampleInput, "pend-key-00002");
      if (a.kind !== "created" || b.kind !== "created") throw new Error("unexpected");
      await solo.store.markPublished(a.order.id, "m");
      const pending = await solo.store.listPending(10);
      expect(pending.map((o) => o.id)).toEqual([b.order.id]);
    } finally {
      await solo.close();
    }
  });

  it("listPending honours its limit", async () => {
    const solo = await startStack();
    try {
      for (let i = 0; i < 4; i++) await solo.store.accept(sampleInput, `lim-key-0000${i}`);
      expect(await solo.store.listPending(3)).toHaveLength(3);
    } finally {
      await solo.close();
    }
  });
});

describe("processing in a transaction", () => {
  async function fresh(key: string): Promise<string> {
    const r = await s.store.accept(sampleInput, key);
    if (r.kind !== "created") throw new Error("unexpected");
    return r.order.id;
  }

  it("marks the order processed and writes the dedupe record", async () => {
    const id = await fresh("proc-key-0001");
    const r = await s.store.process(id, "m1");
    expect(r.kind).toBe("processed");
    const got = await s.store.get(id);
    expect(got?.status).toBe("processed");
    expect(got?.fulfilment).toEqual({ warehouse: "ams-1" });
    const done = await s.firestore.collection("processed").doc(id).get();
    expect(done.data()?.messageId).toBe("m1");
  });

  it("a second delivery is a duplicate and changes nothing", async () => {
    const id = await fresh("proc-key-0002");
    await s.store.process(id, "m1");
    const before = (await s.store.get(id))?.processedAt;
    const again = await s.store.process(id, "m2");
    expect(again.kind).toBe("duplicate");
    expect((await s.store.get(id))?.processedAt).toBe(before);
    const done = await s.firestore.collection("processed").doc(id).get();
    expect(done.data()?.messageId).toBe("m1");
  });

  it("runs the work once when 10 deliveries race", async () => {
    const id = await fresh("proc-key-0003");
    let committed = 0;
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => s.store.process(id, `m${i}`)),
    );
    committed = results.filter((r) => r.kind === "processed").length;
    expect(committed).toBe(1);
    expect(results.filter((r) => r.kind === "duplicate")).toHaveLength(9);
  });

  it("throws OrderMissingError for an unknown order", async () => {
    await expect(s.store.process("ghost", "m1")).rejects.toBeInstanceOf(OrderMissingError);
  });

  it("a throwing processor leaves the order untouched", async () => {
    const id = await fresh("proc-key-0004");
    await expect(
      s.store.process(id, "m1", () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect((await s.store.get(id))?.status).toBe("accepted");
    expect((await s.firestore.collection("processed").doc(id).get()).exists).toBe(false);
  });

  it("recordFailure counts up per message id, also under concurrency", async () => {
    const counts = await Promise.all(Array.from({ length: 6 }, () => s.store.recordFailure("fm-1", "e")));
    expect([...counts].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(await s.store.recordFailure("fm-2", "e")).toBe(1);
  });

  it("markFailed sets the reason but never overwrites a processed order", async () => {
    const a = await fresh("proc-key-0005");
    await s.store.markFailed(a, "gave up");
    expect(await s.store.get(a)).toMatchObject({ status: "failed", failure: "gave up" });
    const b = await fresh("proc-key-0006");
    await s.store.process(b, "m1");
    await s.store.markFailed(b, "late");
    expect((await s.store.get(b))?.status).toBe("processed");
  });
});

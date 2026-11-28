import { beforeEach, describe, expect, it } from "vitest";
import { orderEvent } from "../../src/bus.ts";
import { handlePush, type WorkerDeps } from "../../src/worker.ts";
import { FakeBus, MemoryStore, envelope, sampleInput } from "../fakes.ts";

let store: MemoryStore;
let bus: FakeBus;
let deps: WorkerDeps;
let orderId: string;

beforeEach(async () => {
  store = new MemoryStore();
  bus = new FakeBus();
  deps = { store, bus, deadLetterTopic: "dead", maxAttempts: 3 };
  const r = await store.accept(sampleInput, "key-0000001");
  if (r.kind !== "created") throw new Error("setup");
  orderId = r.order.id;
});

describe("handlePush", () => {
  it("processes an order and acks with 200", async () => {
    const r = await handlePush(deps, envelope("m1", orderEvent(orderId)));
    expect(r).toEqual({ status: 200, outcome: "processed" });
    expect(store.orders.get(orderId)?.status).toBe("processed");
    expect(store.orders.get(orderId)?.fulfilment).toEqual({ warehouse: "ams-1" });
  });

  it("acks a second delivery of the same order without doing the work again", async () => {
    let calls = 0;
    deps.processor = () => {
      calls += 1;
      return { warehouse: "w" };
    };
    await handlePush(deps, envelope("m1", orderEvent(orderId)));
    const again = await handlePush(deps, envelope("m2", orderEvent(orderId)));
    expect(again).toEqual({ status: 200, outcome: "duplicate" });
    expect(calls).toBe(1);
  });

  it("rejects an envelope with no message id as 400", async () => {
    expect((await handlePush(deps, { message: { data: "" } })).status).toBe(400);
    expect((await handlePush(deps, "nope")).status).toBe(400);
  });

  it("sends an unparseable payload straight to the dead-letter topic", async () => {
    const r = await handlePush(deps, envelope("m9", "this is not json"));
    expect(r).toEqual({ status: 200, outcome: "dead-lettered" });
    expect(bus.sent).toHaveLength(1);
    expect(bus.sent[0]?.topic).toBe("dead");
    expect(bus.sent[0]?.attributes.originalMessageId).toBe("m9");
  });

  it("dead-letters a JSON payload of the wrong shape", async () => {
    const r = await handlePush(deps, envelope("m8", { type: "order.cancelled", version: 1, orderId }));
    expect(r.outcome).toBe("dead-lettered");
  });

  it("dead-letters a message with no data at all", async () => {
    const r = await handlePush(deps, { message: { messageId: "m7" } });
    expect(r.outcome).toBe("dead-lettered");
  });

  it("answers 500 while attempts remain", async () => {
    deps.processor = () => {
      throw new Error("warehouse API down");
    };
    expect(await handlePush(deps, envelope("m1", orderEvent(orderId)))).toEqual({ status: 500, outcome: "retry" });
    expect(await handlePush(deps, envelope("m1", orderEvent(orderId)))).toEqual({ status: 500, outcome: "retry" });
    expect(bus.sent).toHaveLength(0);
  });

  it("dead-letters on the last allowed attempt and marks the order failed", async () => {
    deps.processor = () => {
      throw new Error("warehouse API down");
    };
    for (let i = 0; i < 2; i++) await handlePush(deps, envelope("m1", orderEvent(orderId)));
    const last = await handlePush(deps, envelope("m1", orderEvent(orderId)));
    expect(last).toEqual({ status: 200, outcome: "dead-lettered" });
    expect(bus.sent).toHaveLength(1);
    expect(store.orders.get(orderId)?.status).toBe("failed");
    expect(store.orders.get(orderId)?.failure).toMatch(/gave up after 3 attempts/);
  });

  it("counts attempts per message id, not across messages", async () => {
    deps.processor = () => {
      throw new Error("down");
    };
    await handlePush(deps, envelope("a", orderEvent(orderId)));
    await handlePush(deps, envelope("a", orderEvent(orderId)));
    const other = await handlePush(deps, envelope("b", orderEvent(orderId)));
    expect(other.outcome).toBe("retry");
  });

  it("retries an event for an order that does not exist, then dead-letters it", async () => {
    const ghost = envelope("g1", orderEvent("no-such-order"));
    expect((await handlePush(deps, ghost)).outcome).toBe("retry");
    expect((await handlePush(deps, ghost)).outcome).toBe("retry");
    expect((await handlePush(deps, ghost)).outcome).toBe("dead-lettered");
  });

  it("does not ack a dead-letter if the dead-letter publish itself fails", async () => {
    bus.failNext = 1;
    const r = await handlePush(deps, envelope("m6", "garbage"));
    expect(r).toEqual({ status: 500, outcome: "retry" });
    expect(bus.sent).toHaveLength(0);
  });

  it("a succeeded order is not flipped to failed by a late dead-letter", async () => {
    await handlePush(deps, envelope("m1", orderEvent(orderId)));
    await store.markFailed(orderId, "late");
    expect(store.orders.get(orderId)?.status).toBe("processed");
  });
});

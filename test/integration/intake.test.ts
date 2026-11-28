import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { orderEvent, type Bus } from "../../src/bus.ts";
import { republishPending, takeOrder, type IntakeDeps } from "../../src/intake.ts";
import { sampleInput } from "../fakes.ts";
import { pullMessages, startStack, type Stack } from "./stack.ts";

let s: Stack;
beforeAll(async () => {
  s = await startStack();
});
afterAll(async () => {
  await s.close();
});

class FlakyBus implements Bus {
  fail = true;
  constructor(private readonly inner: Bus) {}
  async publish(topic: string, payload: object, attributes?: Record<string, string>): Promise<string> {
    if (this.fail) throw new Error("pubsub unavailable");
    return this.inner.publish(topic, payload, attributes);
  }
}

describe("takeOrder against both emulators", () => {
  it("stores the order, publishes one message and marks it published", async () => {
    const deps: IntakeDeps = { store: s.store, bus: s.bus, ordersTopic: "orders-dead-letter" };
    const r = await takeOrder(deps, sampleInput, "intake-key-0001");
    expect(r.kind).toBe("created");
    if (r.kind !== "created") return;
    expect(r.published).toBe(true);
    const [m] = await pullMessages(s.pubsub, "orders-dead-letter-pull", 1);
    expect(JSON.parse(m?.data ?? "{}")).toEqual(orderEvent(r.order.id));
    expect((await s.store.get(r.order.id))?.publishState).toBe("published");
    expect((await s.store.get(r.order.id))?.messageId).toMatch(/^\d+$/);
  });

  it("keeps the order pending when Pub/Sub is down", async () => {
    const flaky = new FlakyBus(s.bus);
    const deps: IntakeDeps = { store: s.store, bus: flaky, ordersTopic: "orders-dead-letter" };
    const r = await takeOrder(deps, sampleInput, "intake-key-0002");
    if (r.kind !== "created") throw new Error("unexpected");
    expect(r.published).toBe(false);
    expect((await s.store.get(r.order.id))?.publishState).toBe("pending");
  });

  it("the republish sweep sends what was left pending, once", async () => {
    const solo = await startStack();
    try {
      const flaky = new FlakyBus(solo.bus);
      const deps: IntakeDeps = { store: solo.store, bus: flaky, ordersTopic: "orders-dead-letter" };
      await takeOrder(deps, sampleInput, "sweep-key-0001");
      await takeOrder(deps, { ...sampleInput, customerId: "c2" }, "sweep-key-0002");
      expect(await republishPending(deps)).toEqual({ tried: 2, published: 0 });
      flaky.fail = false;
      expect(await republishPending(deps)).toEqual({ tried: 2, published: 2 });
      expect(await republishPending(deps)).toEqual({ tried: 0, published: 0 });
      const msgs = await pullMessages(solo.pubsub, "orders-dead-letter-pull", 2);
      expect(msgs).toHaveLength(2);
    } finally {
      await solo.close();
    }
  });

  it("a replay of a pending order publishes it and does not duplicate a published one", async () => {
    const solo = await startStack();
    try {
      const flaky = new FlakyBus(solo.bus);
      const down: IntakeDeps = { store: solo.store, bus: flaky, ordersTopic: "orders-dead-letter" };
      const first = await takeOrder(down, sampleInput, "replay-key-0001");
      expect(first.kind === "created" && first.published).toBe(false);
      const up: IntakeDeps = { store: solo.store, bus: solo.bus, ordersTopic: "orders-dead-letter" };
      const second = await takeOrder(up, sampleInput, "replay-key-0001");
      expect(second.kind).toBe("replay");
      expect(second.kind !== "conflict" && second.published).toBe(true);
      const third = await takeOrder(up, sampleInput, "replay-key-0001");
      expect(third.kind).toBe("replay");
      // three requests, one message
      await expect(pullMessages(solo.pubsub, "orders-dead-letter-pull", 2, 3000)).rejects.toThrow(/pulled 1 of 2/);
    } finally {
      await solo.close();
    }
  });

  it("a key reused with another body is a conflict and publishes nothing", async () => {
    const deps: IntakeDeps = { store: s.store, bus: s.bus, ordersTopic: "orders-dead-letter" };
    await takeOrder(deps, sampleInput, "intake-key-0009");
    const r = await takeOrder(deps, { ...sampleInput, customerId: "other" }, "intake-key-0009");
    expect(r.kind).toBe("conflict");
  });
});

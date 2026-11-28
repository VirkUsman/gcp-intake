import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { orderEvent } from "../../src/bus.ts";
import { sampleInput } from "../fakes.ts";
import { PUSH_TOKEN, pullMessages, startStack, waitFor, type Stack } from "./stack.ts";

let s: Stack;
const calls = new Map<string, number>();

beforeAll(async () => {
  s = await startStack({
    serve: true,
    maxAttempts: 3,
    processor: (order) => {
      calls.set(order.id, (calls.get(order.id) ?? 0) + 1);
      if (order.customerId === "always-fails") throw new Error("warehouse rejected the order");
      return { warehouse: "test-1" };
    },
  });
});
afterAll(async () => {
  await s.close();
});

interface Created {
  order: { id: string };
}

async function create(body: object, key: string): Promise<{ status: number; json: Created }> {
  const res = await fetch(`${s.baseUrl}/orders`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Created };
}

async function status(id: string): Promise<string | undefined> {
  return (await s.store.get(id))?.status;
}

describe("HTTP intake to push worker through the emulators", () => {
  it("an order posted over HTTP is processed by the push subscription", async () => {
    const { status: code, json } = await create(sampleInput, "e2e-key-0001");
    expect(code).toBe(201);
    await waitFor("order to be processed", async () => (await status(json.order.id)) === "processed");
    const got = await s.store.get(json.order.id);
    expect(got?.fulfilment).toEqual({ warehouse: "test-1" });
    expect(calls.get(json.order.id)).toBe(1);
  });

  it("GET /orders/:id shows the processed state over HTTP", async () => {
    const { json } = await create({ ...sampleInput, customerId: "c-get" }, "e2e-key-0002");
    await waitFor("processed", async () => (await status(json.order.id)) === "processed");
    const res = await fetch(`${s.baseUrl}/orders/${json.order.id}`);
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("processed");
  });

  it("a duplicate message for an already processed order is acked and not worked twice", async () => {
    const { json } = await create({ ...sampleInput, customerId: "c-dup" }, "e2e-key-0003");
    const id: string = json.order.id;
    await waitFor("first processing", async () => (await status(id)) === "processed");
    const first = (await s.store.get(id))?.processedAt;
    await s.bus.publish("orders", orderEvent(id));
    await s.bus.publish("orders", orderEvent(id));
    // Give the emulator time to push both, then look for any second run.
    await new Promise((r) => setTimeout(r, 2500));
    expect(calls.get(id)).toBe(1);
    expect((await s.store.get(id))?.processedAt).toBe(first);
  });

  it("repeating the HTTP request does not create a second order or message", async () => {
    const a = await create({ ...sampleInput, customerId: "c-rep" }, "e2e-key-0004");
    const b = await create({ ...sampleInput, customerId: "c-rep" }, "e2e-key-0004");
    expect(b.status).toBe(200);
    expect(b.json.order.id).toBe(a.json.order.id);
    await waitFor("processed", async () => (await status(a.json.order.id)) === "processed");
    expect(calls.get(a.json.order.id)).toBe(1);
  });

  it("a message nobody can parse lands in the dead-letter topic and is acked", async () => {
    const id = await s.bus.publish("orders", { not: "an order event" });
    const [m] = await pullMessages(s.pubsub, "orders-dead-letter-pull", 1);
    expect(m?.attributes.originalMessageId).toBe(id);
    expect(m?.attributes.reason).toMatch(/not an order.accepted v1 event/);
  });

  it("a worker that keeps failing is retried by Pub/Sub, then dead-lettered and the order marked failed", async () => {
    const { json } = await create({ ...sampleInput, customerId: "always-fails" }, "e2e-key-0005");
    const id: string = json.order.id;
    await waitFor("order to be failed", async () => (await status(id)) === "failed", 90000);
    expect(calls.get(id)).toBe(3);
    const [m] = await pullMessages(s.pubsub, "orders-dead-letter-pull", 1);
    expect(m?.attributes.reason).toMatch(/gave up after 3 attempts/);
    expect(JSON.parse(m?.data ?? "{}").rawData).toBeTruthy();
    expect((await s.store.get(id))?.failure).toMatch(/warehouse rejected/);
  }, 120000);

  it("the push endpoint refuses a caller without the token", async () => {
    const res = await fetch(`${s.baseUrl}/pubsub/push`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect(res.status).toBe(401);
    const ok = await fetch(`${s.baseUrl}/pubsub/push?token=${PUSH_TOKEN}`, {
      method: "POST",
      body: "{}",
      headers: { "content-type": "application/json" },
    });
    expect(ok.status).toBe(400);
  });
});

import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp, redactUrl } from "../../src/app.ts";
import { orderEvent } from "../../src/bus.ts";
import { FakeBus, MemoryStore, envelope, sampleInput } from "../fakes.ts";

let store: MemoryStore;
let bus: FakeBus;
let app: FastifyInstance;
const KEY = "idem-key-000001";

beforeEach(() => {
  store = new MemoryStore();
  bus = new FakeBus();
  app = buildApp({
    store,
    bus,
    ordersTopic: "orders",
    deadLetterTopic: "dead",
    maxAttempts: 3,
    pushToken: "push-token-0123456789",
    adminToken: "admin-token-0123456789",
  });
});

const post = (body: unknown, key: string | null = KEY) =>
  app.inject({ method: "POST", url: "/orders", payload: body as object, headers: key ? { "idempotency-key": key } : {} });

describe("POST /orders", () => {
  it("creates an order, publishes one event and answers 201", async () => {
    const res = await post(sampleInput);
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.order.totalCents).toBe(2100);
    expect(body.published).toBe(true);
    expect(bus.sent).toHaveLength(1);
    expect(bus.sent[0]?.payload).toEqual(orderEvent(body.order.id));
  });

  it("answers 400 with no Idempotency-Key", async () => {
    expect((await post(sampleInput, null)).statusCode).toBe(400);
    expect(store.orders.size).toBe(0);
  });

  it("answers 400 with the field path for a bad body", async () => {
    const res = await post({ ...sampleInput, currency: "JPY" });
    expect(res.statusCode).toBe(400);
    expect(res.json().issues[0].path).toBe("currency");
  });

  it("a replay returns the same order with 200 and publishes nothing new", async () => {
    const first = (await post(sampleInput)).json();
    const second = await post(sampleInput);
    expect(second.statusCode).toBe(200);
    expect(second.json().order.id).toBe(first.order.id);
    expect(bus.sent).toHaveLength(1);
  });

  it("reusing a key with a different body is 422", async () => {
    await post(sampleInput);
    const res = await post({ ...sampleInput, customerId: "someone-else" });
    expect(res.statusCode).toBe(422);
    expect(store.orders.size).toBe(1);
  });

  it("answers 202 and keeps the order when the publish fails", async () => {
    bus.failNext = 1;
    const res = await post(sampleInput);
    expect(res.statusCode).toBe(202);
    expect(res.json().published).toBe(false);
    expect([...store.orders.values()][0]?.publishState).toBe("pending");
  });

  it("a retry of a 202 request publishes the pending order", async () => {
    bus.failNext = 1;
    const first = (await post(sampleInput)).json();
    const retry = await post(sampleInput);
    expect(retry.statusCode).toBe(200);
    expect(retry.json().published).toBe(true);
    expect(retry.json().order.id).toBe(first.order.id);
    expect(bus.sent).toHaveLength(1);
  });
});

describe("GET /orders/:id and /healthz", () => {
  it("returns a stored order and 404 for an unknown id", async () => {
    const created = (await post(sampleInput)).json();
    expect((await app.inject({ url: `/orders/${created.order.id}` })).statusCode).toBe(200);
    expect((await app.inject({ url: "/orders/nope" })).statusCode).toBe(404);
  });

  it("answers the health check", async () => {
    expect((await app.inject({ url: "/healthz" })).json()).toEqual({ ok: true });
  });
});

describe("POST /pubsub/push", () => {
  const push = (token: string | undefined, body: unknown) =>
    app.inject({ method: "POST", url: `/pubsub/push${token ? `?token=${token}` : ""}`, payload: body as object });

  it("rejects a missing or wrong token with 401", async () => {
    expect((await push(undefined, {})).statusCode).toBe(401);
    expect((await push("wrong-token-0123456789", {})).statusCode).toBe(401);
  });

  it("processes an event with the right token", async () => {
    const created = (await post(sampleInput)).json();
    const res = await push("push-token-0123456789", envelope("m1", orderEvent(created.order.id)));
    expect(res.statusCode).toBe(200);
    expect(res.json().outcome).toBe("processed");
  });

  it("answers 400 for something that is not a Pub/Sub envelope", async () => {
    expect((await push("push-token-0123456789", { hello: 1 })).statusCode).toBe(400);
  });
});

describe("POST /internal/republish", () => {
  const sweep = (token?: string) =>
    app.inject({ method: "POST", url: "/internal/republish", headers: token ? { "x-admin-token": token } : {} });

  it("needs the admin token", async () => {
    expect((await sweep()).statusCode).toBe(401);
  });

  it("publishes orders left pending", async () => {
    bus.failNext = 2;
    await post(sampleInput);
    await post({ ...sampleInput, customerId: "c2" }, "idem-key-000002");
    const res = await sweep("admin-token-0123456789");
    expect(res.json()).toEqual({ tried: 2, published: 2 });
    expect(bus.sent).toHaveLength(2);
  });

  it("is switched off when no admin token is configured", async () => {
    const bare = buildApp({ store, bus, ordersTopic: "o", deadLetterTopic: "d", maxAttempts: 3 });
    expect((await bare.inject({ method: "POST", url: "/internal/republish" })).statusCode).toBe(404);
  });
});

describe("request logging", () => {
  it("does not write the push token to the log", async () => {
    const lines: string[] = [];
    const logged = buildApp(
      { store, bus, ordersTopic: "o", deadLetterTopic: "d", maxAttempts: 3, pushToken: "push-token-0123456789", logLevel: "info" },
      { write: (l) => lines.push(l) },
    );
    await logged.inject({ method: "POST", url: "/pubsub/push?token=push-token-0123456789", payload: {} });
    const all = lines.join("");
    expect(all).toContain("/pubsub/push?token=[redacted]");
    expect(all).not.toContain("push-token-0123456789");
  });

  it("redactUrl leaves other query parameters alone", () => {
    expect(redactUrl("/x?a=1&token=secret&b=2")).toBe("/x?a=1&token=[redacted]&b=2");
  });
});

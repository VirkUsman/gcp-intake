import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureInfra } from "../../src/infra.ts";
import { orderEvent } from "../../src/bus.ts";
import { pullMessages, startStack, type Stack } from "./stack.ts";

let s: Stack;
beforeAll(async () => {
  s = await startStack();
});
afterAll(async () => {
  await s.close();
});

describe("Pub/Sub infra helper and bus", () => {
  it("creates both topics and both subscriptions", async () => {
    const [topics] = await s.pubsub.getTopics();
    const names = topics.map((t) => t.name.split("/").pop());
    expect(names).toContain("orders");
    expect(names).toContain("orders-dead-letter");
    const [subs] = await s.pubsub.getSubscriptions();
    const subNames = subs.map((x) => x.name.split("/").pop());
    expect(subNames).toContain("orders-push");
    expect(subNames).toContain("orders-dead-letter-pull");
  });

  it("can be run twice without an error", async () => {
    await expect(ensureInfra(s.pubsub, s.names, "http://127.0.0.1:1/unused")).resolves.toBeUndefined();
  });

  it("registers the orders subscription as a push subscription with the endpoint", async () => {
    const [meta] = await s.pubsub.subscription("orders-push").getMetadata();
    expect(meta.pushConfig?.pushEndpoint).toBe("http://127.0.0.1:1/unused");
  });

  it("publishes a payload that a pull subscription receives intact", async () => {
    await s.bus.publish("orders-dead-letter", { hello: "world" }, { k: "v" });
    const [m] = await pullMessages(s.pubsub, "orders-dead-letter-pull", 1);
    expect(JSON.parse(m?.data ?? "{}")).toEqual({ hello: "world" });
    expect(m?.attributes.k).toBe("v");
  });

  it("returns a message id from publish", async () => {
    const id = await s.bus.publish("orders-dead-letter", orderEvent("o-1"));
    expect(id).toMatch(/^\d+$/);
    await pullMessages(s.pubsub, "orders-dead-letter-pull", 1);
  });

  it("rejects a publish to a topic that does not exist", async () => {
    await expect(s.bus.publish("no-such-topic", { a: 1 })).rejects.toThrow();
  });
});

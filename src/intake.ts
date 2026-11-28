import { orderEvent, type Bus } from "./bus.ts";
import type { OrderInput, OrderRecord } from "./order.ts";
import type { OrderStore } from "./store.ts";

export interface IntakeDeps {
  store: OrderStore;
  bus: Bus;
  ordersTopic: string;
  log?: { warn: (obj: object, msg: string) => void };
}

export type IntakeResult =
  | { kind: "created"; order: OrderRecord; published: boolean }
  | { kind: "replay"; order: OrderRecord; published: boolean }
  | { kind: "conflict" };

// Write first, publish second. If the publish fails the order stays
// publishState "pending" and either a replay of the same request or the
// republish sweep sends it later. The order is never lost, and a message is
// never sent for an order that was not stored.
export async function takeOrder(deps: IntakeDeps, input: OrderInput, key: string): Promise<IntakeResult> {
  const accepted = await deps.store.accept(input, key);
  if (accepted.kind === "conflict") return accepted;
  const published = await publishPending(deps, accepted.order);
  const order = published ? { ...accepted.order, publishState: "published" as const } : accepted.order;
  return { kind: accepted.kind, order, published: published || accepted.order.publishState === "published" };
}

async function publishPending(deps: IntakeDeps, order: OrderRecord): Promise<boolean> {
  if (order.publishState === "published") return false;
  try {
    const messageId = await deps.bus.publish(deps.ordersTopic, orderEvent(order.id), { orderId: order.id });
    await deps.store.markPublished(order.id, messageId);
    return true;
  } catch (err) {
    deps.log?.warn({ orderId: order.id, err: String(err) }, "publish failed, order left pending");
    return false;
  }
}

export async function republishPending(deps: IntakeDeps, limit = 100): Promise<{ tried: number; published: number }> {
  const pending = await deps.store.listPending(limit);
  let published = 0;
  for (const order of pending) {
    if (await publishPending(deps, order)) published += 1;
  }
  return { tried: pending.length, published };
}

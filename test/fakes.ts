import { randomUUID } from "node:crypto";
import type { Bus } from "../src/bus.ts";
import { bodyHash, keyDocId, totalCents, type OrderInput, type OrderRecord } from "../src/order.ts";
import {
  OrderMissingError,
  defaultProcessor,
  type AcceptResult,
  type Orders,
  type ProcessResult,
  type Processor,
} from "../src/store.ts";

export class MemoryStore implements Orders {
  orders = new Map<string, OrderRecord>();
  idem = new Map<string, { bodyHash: string; orderId: string }>();
  done = new Set<string>();
  attempts = new Map<string, number>();

  async accept(input: OrderInput, key: string): Promise<AcceptResult> {
    const hash = bodyHash(input);
    const seen = this.idem.get(keyDocId(key));
    if (seen) {
      if (seen.bodyHash !== hash) return { kind: "conflict" };
      return { kind: "replay", order: this.orders.get(seen.orderId) as OrderRecord };
    }
    const id = randomUUID();
    const order: OrderRecord = {
      ...input,
      id,
      totalCents: totalCents(input.items),
      status: "accepted",
      publishState: "pending",
      messageId: null,
      createdAt: new Date(0).toISOString(),
      processedAt: null,
      fulfilment: null,
      failure: null,
    };
    this.orders.set(id, order);
    this.idem.set(keyDocId(key), { bodyHash: hash, orderId: id });
    return { kind: "created", order };
  }

  async get(id: string): Promise<OrderRecord | null> {
    return this.orders.get(id) ?? null;
  }

  async markPublished(id: string, messageId: string): Promise<void> {
    const o = this.orders.get(id);
    if (o) this.orders.set(id, { ...o, publishState: "published", messageId });
  }

  async listPending(limit: number): Promise<OrderRecord[]> {
    return [...this.orders.values()].filter((o) => o.publishState === "pending").slice(0, limit);
  }

  async process(orderId: string, _messageId: string, processor: Processor = defaultProcessor): Promise<ProcessResult> {
    if (this.done.has(orderId)) return { kind: "duplicate" };
    const order = this.orders.get(orderId);
    if (!order) throw new OrderMissingError(orderId);
    const fulfilment = processor(order);
    const next = { ...order, status: "processed" as const, processedAt: "t", fulfilment };
    this.orders.set(orderId, next);
    this.done.add(orderId);
    return { kind: "processed", order: next };
  }

  async recordFailure(messageId: string): Promise<number> {
    const n = (this.attempts.get(messageId) ?? 0) + 1;
    this.attempts.set(messageId, n);
    return n;
  }

  async markFailed(orderId: string, reason: string): Promise<void> {
    const o = this.orders.get(orderId);
    if (o && o.status !== "processed") this.orders.set(orderId, { ...o, status: "failed", failure: reason });
  }
}

export class FakeBus implements Bus {
  sent: { topic: string; payload: object; attributes: Record<string, string> }[] = [];
  failNext = 0;
  private n = 0;

  async publish(topic: string, payload: object, attributes: Record<string, string> = {}): Promise<string> {
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error("bus down");
    }
    this.sent.push({ topic, payload, attributes });
    this.n += 1;
    return `m${this.n}`;
  }
}

export const sampleInput: OrderInput = {
  customerId: "cust-1",
  currency: "EUR",
  items: [
    { sku: "TEA-100", quantity: 2, unitPriceCents: 450 },
    { sku: "MUG-7", quantity: 1, unitPriceCents: 1200 },
  ],
};

export function envelope(messageId: string, payload: unknown): object {
  const data = typeof payload === "string" ? payload : JSON.stringify(payload);
  return { message: { messageId, data: Buffer.from(data).toString("base64") }, subscription: "s" };
}

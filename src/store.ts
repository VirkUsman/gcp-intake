import { randomUUID } from "node:crypto";
import { Firestore } from "@google-cloud/firestore";
import { bodyHash, keyDocId, totalCents, type OrderInput, type OrderRecord } from "./order.ts";

export type AcceptResult =
  | { kind: "created"; order: OrderRecord }
  | { kind: "replay"; order: OrderRecord }
  | { kind: "conflict" };

export type ProcessResult = { kind: "processed"; order: OrderRecord } | { kind: "duplicate" };

// What the service layers depend on, so unit tests can swap in a memory store.
export type Orders = Pick<OrderStore, keyof OrderStore>;

export class OrderMissingError extends Error {
  constructor(readonly orderId: string) {
    super(`order ${orderId} not found`);
  }
}

// Runs inside the transaction, so it can be called more than once for one
// order. Keep it free of side effects.
export type Processor = (order: OrderRecord) => { warehouse: string };

export const defaultProcessor: Processor = (order) => ({
  warehouse: order.currency === "PKR" ? "lhr-1" : order.currency === "USD" ? "iad-1" : "ams-1",
});

export class OrderStore {
  constructor(
    private readonly db: Firestore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private orders = () => this.db.collection("orders");
  private idem = () => this.db.collection("idempotency");
  private processed = () => this.db.collection("processed");
  private attempts = () => this.db.collection("attempts");

  async accept(input: OrderInput, key: string): Promise<AcceptResult> {
    const hash = bodyHash(input);
    const idemRef = this.idem().doc(keyDocId(key));
    return this.db.runTransaction(async (tx) => {
      const seen = await tx.get(idemRef);
      if (seen.exists) {
        const data = seen.data() as { bodyHash: string; orderId: string };
        if (data.bodyHash !== hash) return { kind: "conflict" } as const;
        const existing = await tx.get(this.orders().doc(data.orderId));
        return { kind: "replay", order: existing.data() as OrderRecord } as const;
      }
      const id = randomUUID();
      const order: OrderRecord = {
        ...input,
        id,
        totalCents: totalCents(input.items),
        status: "accepted",
        publishState: "pending",
        messageId: null,
        createdAt: this.now().toISOString(),
        processedAt: null,
        fulfilment: null,
        failure: null,
      };
      tx.create(this.orders().doc(id), stripUndefined(order));
      tx.create(idemRef, { bodyHash: hash, orderId: id, createdAt: order.createdAt });
      return { kind: "created", order } as const;
    });
  }

  async get(id: string): Promise<OrderRecord | null> {
    const snap = await this.orders().doc(id).get();
    return snap.exists ? (snap.data() as OrderRecord) : null;
  }

  async markPublished(id: string, messageId: string): Promise<void> {
    await this.orders().doc(id).update({ publishState: "published", messageId });
  }

  // Equality filter on one field and no orderBy, so production Firestore does
  // not need a composite index for it.
  async listPending(limit: number): Promise<OrderRecord[]> {
    const snap = await this.orders().where("publishState", "==", "pending").limit(limit).get();
    return snap.docs.map((d) => d.data() as OrderRecord);
  }

  async process(orderId: string, messageId: string, processor: Processor = defaultProcessor): Promise<ProcessResult> {
    const orderRef = this.orders().doc(orderId);
    const doneRef = this.processed().doc(orderId);
    return this.db.runTransaction(async (tx) => {
      const [done, snap] = await Promise.all([tx.get(doneRef), tx.get(orderRef)]);
      if (done.exists) return { kind: "duplicate" } as const;
      if (!snap.exists) throw new OrderMissingError(orderId);
      const order = snap.data() as OrderRecord;
      const fulfilment = processor(order);
      const processedAt = this.now().toISOString();
      tx.update(orderRef, { status: "processed", processedAt, fulfilment, failure: null });
      tx.create(doneRef, { messageId, processedAt });
      return { kind: "processed", order: { ...order, status: "processed", processedAt, fulfilment } } as const;
    });
  }

  async recordFailure(messageId: string, error: string): Promise<number> {
    const ref = this.attempts().doc(messageId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const count = snap.exists ? (snap.data() as { count: number }).count + 1 : 1;
      tx.set(ref, { count, lastError: error.slice(0, 500), updatedAt: this.now().toISOString() });
      return count;
    });
  }

  async markFailed(orderId: string, reason: string): Promise<void> {
    const ref = this.orders().doc(orderId);
    await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      if ((snap.data() as OrderRecord).status === "processed") return;
      tx.update(ref, { status: "failed", failure: reason.slice(0, 500) });
    });
  }
}

function stripUndefined<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

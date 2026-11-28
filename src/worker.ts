import { z } from "zod";
import type { Bus } from "./bus.ts";
import { OrderMissingError, defaultProcessor, type OrderStore, type Processor } from "./store.ts";

const envelopeSchema = z.object({
  message: z.object({
    data: z.string().optional(),
    messageId: z.string().min(1),
    attributes: z.record(z.string(), z.string()).optional(),
  }),
  subscription: z.string().optional(),
});

const eventSchema = z.object({
  type: z.literal("order.accepted"),
  version: z.literal(1),
  orderId: z.string().min(1),
});

export interface WorkerDeps {
  store: OrderStore;
  bus: Bus;
  deadLetterTopic: string;
  maxAttempts: number;
  processor?: Processor;
}

export type PushOutcome =
  | "processed"
  | "duplicate"
  | "retry"
  | "dead-lettered"
  | "bad-envelope";

export interface PushResult {
  status: number;
  outcome: PushOutcome;
}

// Pub/Sub push treats 2xx as an ack and anything else as a nack, so the
// status code is the whole protocol here.
export async function handlePush(deps: WorkerDeps, body: unknown): Promise<PushResult> {
  const env = envelopeSchema.safeParse(body);
  if (!env.success) return { status: 400, outcome: "bad-envelope" };
  const { messageId, data } = env.data.message;

  const event = decode(data);
  if (!event.ok) {
    // Retrying will never fix a message nobody can read.
    return deadLetter(deps, messageId, data ?? "", event.reason, null);
  }

  try {
    const result = await deps.store.process(event.orderId, messageId, deps.processor ?? defaultProcessor);
    return { status: 200, outcome: result.kind };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const attempts = await deps.store.recordFailure(messageId, reason);
    if (attempts < deps.maxAttempts) return { status: 500, outcome: "retry" };
    const orderId = err instanceof OrderMissingError ? null : event.orderId;
    return deadLetter(deps, messageId, data ?? "", `gave up after ${attempts} attempts: ${reason}`, orderId);
  }
}

function decode(data: string | undefined): { ok: true; orderId: string } | { ok: false; reason: string } {
  if (!data) return { ok: false, reason: "empty message" };
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(data, "base64").toString("utf8"));
  } catch {
    return { ok: false, reason: "payload is not JSON" };
  }
  const parsed = eventSchema.safeParse(json);
  if (!parsed.success) return { ok: false, reason: "payload is not an order.accepted v1 event" };
  return { ok: true, orderId: parsed.data.orderId };
}

async function deadLetter(
  deps: WorkerDeps,
  messageId: string,
  rawData: string,
  reason: string,
  orderId: string | null,
): Promise<PushResult> {
  try {
    await deps.bus.publish(
      deps.deadLetterTopic,
      { originalMessageId: messageId, reason, rawData },
      { originalMessageId: messageId, reason: reason.slice(0, 200) },
    );
  } catch {
    // Acking now would lose the message. Let Pub/Sub deliver it again.
    return { status: 500, outcome: "retry" };
  }
  if (orderId) await deps.store.markFailed(orderId, reason);
  return { status: 200, outcome: "dead-lettered" };
}

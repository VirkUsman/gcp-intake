import { createHash } from "node:crypto";
import { z } from "zod";

export const CURRENCIES = ["USD", "EUR", "GBP", "PKR"] as const;

const itemSchema = z
  .object({
    sku: z.string().regex(/^[A-Z0-9-]{3,32}$/, "sku must be 3 to 32 of A-Z, 0-9, dash"),
    quantity: z.number().int().min(1).max(1000),
    unitPriceCents: z.number().int().min(0).max(10_000_000),
  })
  .strict();

export const orderInputSchema = z
  .object({
    customerId: z.string().min(1).max(64),
    currency: z.enum(CURRENCIES),
    items: z.array(itemSchema).min(1).max(100),
    note: z.string().max(500).optional(),
  })
  .strict();

export type OrderInput = z.infer<typeof orderInputSchema>;
export type PublishState = "pending" | "published";
export type OrderStatus = "accepted" | "processed" | "failed";

export interface OrderRecord extends OrderInput {
  id: string;
  totalCents: number;
  status: OrderStatus;
  publishState: PublishState;
  messageId: string | null;
  createdAt: string;
  processedAt: string | null;
  fulfilment: { warehouse: string } | null;
  failure: string | null;
}

export function totalCents(items: OrderInput["items"]): number {
  return items.reduce((sum, it) => sum + it.quantity * it.unitPriceCents, 0);
}

// Same input, same string, whatever order the client sent the keys in.
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function bodyHash(input: OrderInput): string {
  return createHash("sha256").update(canonicalJson(input)).digest("hex");
}

const KEY_RE = /^[\x21-\x7e]{8,128}$/;

export function validIdempotencyKey(key: string | undefined): key is string {
  return key !== undefined && KEY_RE.test(key);
}

export function keyDocId(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

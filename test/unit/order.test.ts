import { describe, expect, it } from "vitest";
import { bodyHash, canonicalJson, keyDocId, orderInputSchema, totalCents, validIdempotencyKey } from "../../src/order.ts";
import { sampleInput } from "../fakes.ts";

describe("order schema", () => {
  it("accepts a normal order", () => {
    expect(orderInputSchema.safeParse(sampleInput).success).toBe(true);
  });

  it("rejects an empty item list", () => {
    expect(orderInputSchema.safeParse({ ...sampleInput, items: [] }).success).toBe(false);
  });

  it("rejects a fractional quantity", () => {
    const bad = { ...sampleInput, items: [{ sku: "TEA-100", quantity: 1.5, unitPriceCents: 100 }] };
    expect(orderInputSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects a lowercase sku", () => {
    const bad = { ...sampleInput, items: [{ sku: "tea-100", quantity: 1, unitPriceCents: 100 }] };
    expect(orderInputSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects a currency it does not know", () => {
    expect(orderInputSchema.safeParse({ ...sampleInput, currency: "JPY" }).success).toBe(false);
  });

  it("rejects unknown top-level fields instead of dropping them", () => {
    expect(orderInputSchema.safeParse({ ...sampleInput, couponCode: "X" }).success).toBe(false);
  });

  it("rejects a negative price", () => {
    const bad = { ...sampleInput, items: [{ sku: "TEA-100", quantity: 1, unitPriceCents: -1 }] };
    expect(orderInputSchema.safeParse(bad).success).toBe(false);
  });

  it("caps the note length", () => {
    expect(orderInputSchema.safeParse({ ...sampleInput, note: "x".repeat(501) }).success).toBe(false);
    expect(orderInputSchema.safeParse({ ...sampleInput, note: "x".repeat(500) }).success).toBe(true);
  });

  it("caps the item count at 100", () => {
    const item = { sku: "TEA-100", quantity: 1, unitPriceCents: 1 };
    expect(orderInputSchema.safeParse({ ...sampleInput, items: Array(101).fill(item) }).success).toBe(false);
    expect(orderInputSchema.safeParse({ ...sampleInput, items: Array(100).fill(item) }).success).toBe(true);
  });
});

describe("totals and hashing", () => {
  it("sums quantity times unit price in integer cents", () => {
    expect(totalCents(sampleInput.items)).toBe(2 * 450 + 1200);
  });

  it("does not drift on prices that break floats", () => {
    const items = Array.from({ length: 10 }, () => ({ sku: "TEA-100", quantity: 3, unitPriceCents: 10 }));
    expect(totalCents(items)).toBe(300);
  });

  it("canonicalJson ignores key order", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
  });

  it("canonicalJson keeps array order", () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });

  it("the body hash is the same for reordered keys", () => {
    const reordered = { items: sampleInput.items, currency: "EUR", customerId: "cust-1" } as typeof sampleInput;
    expect(bodyHash(reordered)).toBe(bodyHash(sampleInput));
  });

  it("the body hash changes when a quantity changes", () => {
    const changed = { ...sampleInput, items: [{ sku: "TEA-100", quantity: 3, unitPriceCents: 450 }] };
    expect(bodyHash(changed)).not.toBe(bodyHash(sampleInput));
  });

  it("an absent note and an undefined note hash the same", () => {
    expect(bodyHash({ ...sampleInput, note: undefined })).toBe(bodyHash(sampleInput));
  });
});

describe("idempotency keys", () => {
  it("accepts 8 to 128 printable characters", () => {
    expect(validIdempotencyKey("abcdefgh")).toBe(true);
    expect(validIdempotencyKey("a".repeat(128))).toBe(true);
  });

  it("rejects short, long, spaced and missing keys", () => {
    expect(validIdempotencyKey("short")).toBe(false);
    expect(validIdempotencyKey("a".repeat(129))).toBe(false);
    expect(validIdempotencyKey("has a space")).toBe(false);
    expect(validIdempotencyKey(undefined)).toBe(false);
  });

  it("derives a document id with no slash in it", () => {
    expect(keyDocId("a/b/c/d/e/f/g/h")).toMatch(/^[0-9a-f]{64}$/);
  });
});

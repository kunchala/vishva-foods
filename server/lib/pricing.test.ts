import { describe, expect, it } from "vitest";
import { priceOrder, mergeLines } from "./pricing.js";
import { verifyPaymentIntentForOrder, type PaymentIntentLike } from "./payments.js";
import { createOrderSchema, parseOrThrow } from "./validation.js";
import { HttpError } from "./httpError.js";
import { toCents } from "./config.js";

const PANEER = "178619cc-cecc-4982-a6e7-0e760e607705";
const SAMOSA = "58af9a1e-9123-4460-a630-b05ad88da837";
const KABAB = "8424acdb-f864-431a-89d2-13999177d99f";
const menu = [
  { id: PANEER, name: "Paneer Tikka", price: "14.99", available: true },
  { id: SAMOSA, name: "Samosa (2 pcs)", price: 7.99, available: null },
  { id: KABAB, name: "Hara Bhara Kabab", price: "12.99", available: false },
];

function codeOf(fn: () => unknown) {
  try {
    fn();
  } catch (e) {
    return (e as HttpError).code;
  }
  return "no-error";
}

describe("pricing", () => {
  it("prices from the menu in integer cents (14.99 → 1.27 tax → 16.26)", () => {
    const r = priceOrder([{ id: PANEER, qty: 1 }], menu);
    expect(r).toMatchObject({ subtotalCents: 1499, taxCents: 127, totalCents: 1626 });
    expect(r.lines[0]).toEqual({ id: PANEER, name: "Paneer Tikka", price: 14.99, qty: 1 });
  });

  it("matches the client's cent math for awkward subtotals", () => {
    for (let qty = 1; qty <= 50; qty++) {
      const r = priceOrder([{ id: SAMOSA, qty }], menu);
      const clientSub = Math.round(7.99 * 100) * qty;
      expect(r.taxCents).toBe(Math.round(clientSub * 0.085));
      expect(r.totalCents).toBe(clientSub + Math.round(clientSub * 0.085));
    }
  });

  it("merges duplicate ids and enforces the per-dish cap after merging", () => {
    expect(mergeLines([{ id: "a", qty: 2 }, { id: "a", qty: 3 }])).toEqual([{ id: "a", qty: 5 }]);
    expect(codeOf(() => mergeLines([{ id: "a", qty: 30 }, { id: "a", qty: 30 }]))).toBe("INVALID_REQUEST");
  });

  it("rejects sold-out and unknown dishes and says which to remove", () => {
    try {
      priceOrder([{ id: KABAB, qty: 1 }, { id: "app-1", qty: 1 }, { id: PANEER, qty: 1 }], menu);
      throw new Error("should have thrown");
    } catch (e) {
      const err = e as HttpError;
      expect(err.code).toBe("CART_CHANGED");
      expect(err.details?.removeIds).toEqual(["app-1", KABAB]);
      expect(err.message).toContain("Hara Bhara Kabab is sold out");
    }
  });

  it("never sells a $0 dish", () => {
    expect(codeOf(() => priceOrder([{ id: "x", qty: 1 }], [{ id: "x", name: "Bad", price: 0, available: true }]))).toBe(
      "CART_CHANGED"
    );
  });
});

describe("payment verification", () => {
  const order = { id: "11111111-1111-4111-8111-111111111111", total: "16.26" };
  const good: PaymentIntentLike = {
    id: "pi_abcdefgh123",
    status: "succeeded",
    amount: 1626,
    amount_received: 1626,
    currency: "usd",
    metadata: { orderId: order.id },
  };
  it("accepts a matching succeeded payment", () => {
    expect(() => verifyPaymentIntentForOrder(good, order)).not.toThrow();
  });
  it.each([
    ["another order's payment", { metadata: { orderId: "22222222-2222-4222-8222-222222222222" } }, "PAYMENT_MISMATCH"],
    ["no metadata", { metadata: null }, "PAYMENT_MISMATCH"],
    ["underpayment", { amount: 50, amount_received: 50 }, "PAYMENT_MISMATCH"],
    ["wrong currency", { currency: "eur" }, "PAYMENT_MISMATCH"],
    ["not succeeded", { status: "requires_payment_method", amount_received: 0 }, "PAYMENT_INCOMPLETE"],
    ["processing", { status: "processing", amount_received: 0 }, "PAYMENT_INCOMPLETE"],
  ])("rejects %s", (_label, patch, code) => {
    expect(codeOf(() => verifyPaymentIntentForOrder({ ...good, ...patch } as PaymentIntentLike, order))).toBe(code);
  });
  it("money conversion is exact for DB numeric strings", () => {
    expect(toCents("16.26")).toBe(1626);
    expect(toCents(14.99)).toBe(1499);
    expect(toCents("0.29")).toBe(29);
  });
});

describe("validation", () => {
  const base = {
    customer_name: "Priya",
    customer_email: " Priya@Example.com ",
    customer_phone: "+1 (703) 555-0123",
    items: [{ id: PANEER, qty: 1 }],
  };
  it("normalizes and strips unknown fields (client prices/totals never pass through)", () => {
    const r = parseOrThrow(createOrderSchema, { ...base, total: 0.01, subtotal: 0.01, paid: true, items: [{ id: PANEER, qty: 1, price: 0.01 }] });
    expect(r.customer_email).toBe("priya@example.com");
    expect(r).not.toHaveProperty("total");
    expect(r).not.toHaveProperty("paid");
    expect(r.items[0]).toEqual({ id: PANEER, qty: 1 });
  });
  it.each([
    ["empty cart", { items: [] }, "Your cart is empty"],
    ["zero qty", { items: [{ id: PANEER, qty: 0 }] }, "Quantities must be at least 1"],
    ["fractional qty", { items: [{ id: PANEER, qty: 1.5 }] }, "Quantities must be whole numbers"],
    ["huge qty", { items: [{ id: PANEER, qty: 999 }] }, "Maximum 50"],
    ["string qty", { items: [{ id: PANEER, qty: "2" }] }, "Missing or invalid cart items"],
    ["bad email", { customer_email: "not-an-email" }, "valid email"],
    ["short phone", { customer_phone: "555-1234" }, "valid phone"],
    ["blank name", { customer_name: "   " }, "Please enter your name"],
    ["missing name", { customer_name: undefined }, "Missing or invalid name"],
  ])("rejects %s", (_l, patch, msg) => {
    try {
      parseOrThrow(createOrderSchema, { ...base, ...patch });
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as HttpError).status).toBe(400);
      expect((e as HttpError).message).toContain(msg);
    }
  });
});

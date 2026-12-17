// =============================================================
// VISHVA FOODS — Payment verification (pure, unit-tested)
// A Stripe PaymentIntent only counts as payment for an order when
// it (1) succeeded, (2) was created for THIS order, (3) is in USD,
// and (4) collected exactly the order total. Without this, a $0.50
// payment for one order could be replayed to "pay" another.
// =============================================================
import { CURRENCY, toCents } from "./config.js";
import { HttpError } from "./httpError.js";

export interface PaymentIntentLike {
  id: string;
  status: string;
  amount: number;
  amount_received: number;
  currency: string;
  metadata?: Record<string, string> | null;
  client_secret?: string | null;
}

export const REUSABLE_PI_STATUSES = new Set([
  "requires_payment_method",
  "requires_confirmation",
  "requires_action",
]);

export function paymentIntentBelongsTo(pi: PaymentIntentLike, orderId: string): boolean {
  return pi.metadata?.orderId === orderId;
}

export function verifyPaymentIntentForOrder(
  pi: PaymentIntentLike,
  order: { id: string; total: number | string }
): void {
  if (!paymentIntentBelongsTo(pi, order.id)) {
    throw new HttpError(409, "This payment does not belong to this order.", "PAYMENT_MISMATCH");
  }
  if ((pi.currency || "").toLowerCase() !== CURRENCY) {
    throw new HttpError(409, "Payment currency does not match.", "PAYMENT_MISMATCH");
  }
  if (pi.status !== "succeeded") {
    throw new HttpError(409, `Payment not completed (${pi.status}).`, "PAYMENT_INCOMPLETE");
  }
  if (pi.amount_received !== toCents(order.total)) {
    throw new HttpError(409, "Payment amount does not match the order total.", "PAYMENT_MISMATCH");
  }
}

/** Stripe "no such object" errors (e.g. test-mode id after switching to live keys). */
export function isStripeMissingResource(err: unknown): boolean {
  const e = err as { code?: string; statusCode?: number; type?: string } | null;
  return Boolean(e && (e.code === "resource_missing" || e.statusCode === 404));
}

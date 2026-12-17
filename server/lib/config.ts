// =============================================================
// VISHVA FOODS — Business rules & shared server constants
// Single source of truth for anything that touches money or what
// kind of orders can exist. Pickup-only is enforced here AND in
// the database (migration 004). Re-enabling delivery is a code +
// migration change, never a silent toggle, so they can't disagree.
// =============================================================

export const FULFILLMENT_MODE = "pickup" as const;
export const TAX_RATE = 0.085; // must match client/src/contexts/CartContext.tsx
export const CURRENCY = "usd";
export const STRIPE_MIN_CHARGE_CENTS = 50; // Stripe's USD minimum

export const MAX_LINE_ITEMS = 50;
export const MAX_QTY_PER_ITEM = 50;

// Throttles on *unpaid* order creation (stops runaway loops / junk rows).
export const MAX_UNPAID_PER_EMAIL = 8;
export const UNPAID_EMAIL_WINDOW_MIN = 15;
export const MAX_UNPAID_GLOBAL = 200;
export const UNPAID_GLOBAL_WINDOW_MIN = 10;

// Statuses the kitchen can set on a pickup order.
// "delivered" is the stored value shown to customers as "Picked up".
export const ADMIN_STATUSES = ["received", "preparing", "ready", "delivered", "cancelled"] as const;
export type AdminStatus = (typeof ADMIN_STATUSES)[number];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

/** Dollars (number, or numeric string from Postgres) → integer cents. */
export function toCents(dollars: number | string): number {
  const n = typeof dollars === "string" ? Number(dollars) : dollars;
  if (typeof n !== "number" || !Number.isFinite(n)) {
    throw new Error(`Invalid money value: ${String(dollars)}`);
  }
  return Math.round(n * 100);
}

export function fromCents(cents: number): number {
  return Math.round(cents) / 100;
}

export function shortOrderId(id: string): string {
  return `VF-${id.slice(0, 8).toUpperCase()}`;
}

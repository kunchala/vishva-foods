// =============================================================
// VISHVA FOODS — Server-side pricing (pure, unit-tested)
// The ONLY place an order's money is computed. Prices come from the
// menu_items table; the browser only tells us item ids + quantities.
// All math is in integer cents to avoid floating-point drift.
// =============================================================
import { MAX_QTY_PER_ITEM, STRIPE_MIN_CHARGE_CENTS, TAX_RATE, fromCents, toCents } from "./config.js";
import { HttpError } from "./httpError.js";

export interface MenuRow {
  id: string;
  name: string;
  price: number | string;
  available: boolean | null;
}

export interface RequestedLine {
  id: string;
  qty: number;
}

export interface PricedLine {
  id: string;
  name: string;
  price: number; // dollars, from the database
  qty: number;
}

export interface PricingResult {
  lines: PricedLine[];
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
}

/** Merge duplicate ids (a crafted request could repeat them) and re-check the qty cap. */
export function mergeLines(lines: RequestedLine[]): RequestedLine[] {
  const merged = new Map<string, number>();
  for (const l of lines) merged.set(l.id, (merged.get(l.id) ?? 0) + l.qty);
  const out: RequestedLine[] = [];
  merged.forEach((qty, id) => {
    if (qty > MAX_QTY_PER_ITEM) {
      throw new HttpError(400, `Maximum ${MAX_QTY_PER_ITEM} of any one dish`, "INVALID_REQUEST");
    }
    out.push({ id, qty });
  });
  return out;
}

export function taxForSubtotal(subtotalCents: number): number {
  return Math.round(subtotalCents * TAX_RATE);
}

export function priceOrder(requested: RequestedLine[], menu: MenuRow[]): PricingResult {
  const lines = mergeLines(requested);
  const byId = new Map(menu.map((m) => [m.id, m]));

  const unknownIds: string[] = [];
  const soldOut: MenuRow[] = [];
  for (const l of lines) {
    const m = byId.get(l.id);
    if (!m) unknownIds.push(l.id);
    else if (m.available === false) soldOut.push(m);
  }

  if (unknownIds.length || soldOut.length) {
    const parts: string[] = [];
    if (soldOut.length) {
      const names = soldOut.map((m) => m.name).join(", ");
      parts.push(`${names} ${soldOut.length === 1 ? "is" : "are"} sold out right now`);
    }
    if (unknownIds.length) parts.push("some items are no longer on the menu");
    throw new HttpError(
      409,
      `Sorry — ${parts.join(" and ")}. We've removed ${
        unknownIds.length + soldOut.length === 1 ? "it" : "them"
      } from your cart; please review and try again.`,
      "CART_CHANGED",
      { removeIds: [...unknownIds, ...soldOut.map((m) => m.id)] }
    );
  }

  let subtotalCents = 0;
  const priced: PricedLine[] = lines.map((l) => {
    const m = byId.get(l.id)!;
    const unitCents = toCents(m.price);
    if (unitCents <= 0) {
      // A $0 or negative price in the DB is a data error — never sell it.
      throw new HttpError(409, `${m.name} can't be ordered right now.`, "CART_CHANGED", { removeIds: [m.id] });
    }
    subtotalCents += unitCents * l.qty;
    return { id: m.id, name: m.name, price: fromCents(unitCents), qty: l.qty };
  });

  const taxCents = taxForSubtotal(subtotalCents);
  const totalCents = subtotalCents + taxCents;
  if (totalCents < STRIPE_MIN_CHARGE_CENTS) {
    throw new HttpError(400, "Order total is below the $0.50 card minimum.", "BELOW_MINIMUM");
  }
  return { lines: priced, subtotalCents, taxCents, totalCents };
}

// =============================================================
// VISHVA FOODS — Orders core logic (server) — the money path
//
// Guarantees:
//  • Pickup-only: no other fulfillment type can be created.
//  • Prices/totals are computed here from the DB menu, never taken
//    from the browser.
//  • An order is marked paid only by a verified Stripe
//    PaymentIntent (right order, right amount, succeeded).
//  • finalizePaidOrder is atomic (conditional UPDATE … WHERE
//    paid = false), so webhook + confirm-page racing can't
//    double-finalize; the confirmation email is claimed atomically
//    so it goes out exactly once and is retried if it failed.
// =============================================================
import { getSupabaseAdmin } from "./supabaseAdmin.js";
import { isEmailConfigured, sendOrderConfirmationEmail } from "./email.js";
import { HttpError } from "./httpError.js";
import {
  FULFILLMENT_MODE,
  MAX_UNPAID_GLOBAL,
  MAX_UNPAID_PER_EMAIL,
  UNPAID_EMAIL_WINDOW_MIN,
  UNPAID_GLOBAL_WINDOW_MIN,
  fromCents,
  isUuid,
  toCents,
} from "./config.js";
import { priceOrder, type MenuRow, type PricedLine } from "./pricing.js";
import { verifyPaymentIntentForOrder, type PaymentIntentLike } from "./payments.js";
import { availabilitySchema, createOrderSchema, parseOrThrow, statusSchema } from "./validation.js";

export interface OrderRow {
  id: string;
  created_at: string;
  updated_at: string | null;
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  items: PricedLine[];
  subtotal: number | string;
  tax: number | string;
  delivery_fee: number | string | null;
  total: number | string;
  fulfillment_type: "pickup" | "delivery";
  delivery_address: unknown;
  status: string;
  paid: boolean;
  stripe_payment_intent_id: string | null;
  /** Repurposed: true once the confirmation email (which carries the pickup address) has gone out. */
  pickup_address_sent: boolean | null;
}

function db() {
  const client = getSupabaseAdmin();
  if (!client) {
    throw new HttpError(503, "Online ordering is temporarily unavailable. Please try again shortly.", "NOT_CONFIGURED");
  }
  return client;
}

function dbFail(context: string, error: { message?: string; code?: string }): never {
  throw new Error(`${context}: ${error.message ?? "unknown"} (${error.code ?? "no code"})`);
}

function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain) return "your email";
  return `${local.slice(0, 2)}${local.length > 2 ? "***" : ""}@${domain}`;
}

/** What the public /api/orders/:id endpoint may reveal to anyone holding the order link. */
export function toPublicOrder(o: OrderRow) {
  return {
    id: o.id,
    created_at: o.created_at,
    updated_at: o.updated_at,
    status: o.status,
    paid: Boolean(o.paid),
    fulfillment_type: o.fulfillment_type,
    items: (o.items ?? []).map((i) => ({ name: i.name, qty: i.qty, price: Number(i.price) })),
    subtotal: Number(o.subtotal),
    tax: Number(o.tax),
    total: Number(o.total),
    customer_email: maskEmail(o.customer_email),
  };
}

async function logStatus(orderId: string, status: string, note: string) {
  const { error } = await db().from("order_status_log").insert([{ order_id: orderId, status, note }]);
  if (error) console.error(`order_status_log insert failed for ${orderId}:`, error.message);
}

async function enforceThrottle(email: string) {
  const client = db();
  const emailSince = new Date(Date.now() - UNPAID_EMAIL_WINDOW_MIN * 60_000).toISOString();
  const globalSince = new Date(Date.now() - UNPAID_GLOBAL_WINDOW_MIN * 60_000).toISOString();

  const perEmail = await client
    .from("orders")
    .select("id", { count: "exact", head: true })
    .eq("customer_email", email)
    .eq("paid", false)
    .gte("created_at", emailSince);
  if (!perEmail.error && (perEmail.count ?? 0) >= MAX_UNPAID_PER_EMAIL) {
    throw new HttpError(
      429,
      "You have several unfinished checkouts. Please complete one or try again in a few minutes.",
      "RATE_LIMITED"
    );
  }

  const global = await client
    .from("orders")
    .select("id", { count: "exact", head: true })
    .eq("paid", false)
    .gte("created_at", globalSince);
  if (!global.error && (global.count ?? 0) >= MAX_UNPAID_GLOBAL) {
    throw new HttpError(429, "We're receiving a lot of orders right now. Please try again in a few minutes.", "RATE_LIMITED");
  }
}

// ── Create ──────────────────────────────────────────────────

export async function createPendingOrder(raw: unknown): Promise<OrderRow> {
  const input = parseOrThrow(createOrderSchema, raw);

  if (input.fulfillment_type !== undefined && input.fulfillment_type !== FULFILLMENT_MODE) {
    throw new HttpError(400, "Vishva Foods is pickup-only right now — delivery isn't available.", "PICKUP_ONLY");
  }

  const client = db();

  // Only well-formed UUIDs can be menu rows (stale carts may hold seed ids like "app-1").
  const ids = Array.from(new Set(input.items.map((i) => i.id))).filter(isUuid);
  let menu: MenuRow[] = [];
  if (ids.length) {
    const { data, error } = await client.from("menu_items").select("id,name,price,available").in("id", ids);
    if (error) dbFail("menu lookup", error);
    menu = (data ?? []) as MenuRow[];
  }

  const priced = priceOrder(input.items, menu);

  if (input.client_total !== undefined) {
    const drift = Math.abs(toCents(input.client_total) - priced.totalCents);
    if (drift > 1) {
      throw new HttpError(
        409,
        "Some prices changed since you added these dishes. We've updated your cart — please check the new total.",
        "PRICES_CHANGED",
        {
          prices: Object.fromEntries(priced.lines.map((l) => [l.id, l.price])),
          total: fromCents(priced.totalCents),
        }
      );
    }
  }

  await enforceThrottle(input.customer_email);

  const { data, error } = await client
    .from("orders")
    .insert([
      {
        customer_name: input.customer_name,
        customer_email: input.customer_email,
        customer_phone: input.customer_phone,
        items: priced.lines,
        subtotal: fromCents(priced.subtotalCents),
        tax: fromCents(priced.taxCents),
        delivery_fee: 0,
        total: fromCents(priced.totalCents),
        fulfillment_type: FULFILLMENT_MODE,
        delivery_address: null,
        status: "received",
        paid: false,
      },
    ])
    .select()
    .single();
  if (error) dbFail("create order", error);
  return data as OrderRow;
}

// ── Read ────────────────────────────────────────────────────

export async function getOrder(orderId: string): Promise<OrderRow | null> {
  if (!isUuid(orderId)) return null;
  const { data, error } = await db().from("orders").select("*").eq("id", orderId).maybeSingle();
  if (error) dbFail("fetch order", error);
  return (data as OrderRow | null) ?? null;
}

export async function requireOrder(orderId: string): Promise<OrderRow> {
  const order = await getOrder(orderId);
  if (!order) throw new HttpError(404, "Order not found", "ORDER_NOT_FOUND");
  return order;
}

/** Kitchen queue: paid orders only (unpaid = abandoned checkouts, never cooked). */
export async function listPaidOrders(limit = 100): Promise<OrderRow[]> {
  const { data, error } = await db()
    .from("orders")
    .select("*")
    .eq("paid", true)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) dbFail("list orders", error);
  return (data ?? []) as OrderRow[];
}

// ── Payment bookkeeping ─────────────────────────────────────

export async function savePaymentIntentId(orderId: string, paymentIntentId: string) {
  const { error } = await db()
    .from("orders")
    .update({ stripe_payment_intent_id: paymentIntentId, updated_at: new Date().toISOString() })
    .eq("id", orderId)
    .eq("paid", false);
  if (error) dbFail("save payment intent", error);
}

/** Send the confirmation email at most once per order; retried on later calls if it failed. */
export async function ensureConfirmationEmail(order: OrderRow): Promise<void> {
  if (!order.paid || order.pickup_address_sent || !isEmailConfigured()) return;
  const client = db();
  const { data: claimed, error } = await client
    .from("orders")
    .update({ pickup_address_sent: true })
    .eq("id", order.id)
    .eq("paid", true)
    .eq("pickup_address_sent", false)
    .select("id")
    .maybeSingle();
  if (error || !claimed) return; // someone else is sending (or already sent) it

  let sent = false;
  try {
    sent = await sendOrderConfirmationEmail(order);
  } catch (e) {
    console.error(`Confirmation email failed for ${order.id}:`, e);
  }
  if (!sent) {
    await client.from("orders").update({ pickup_address_sent: false }).eq("id", order.id);
  }
}

/**
 * Idempotently, atomically mark an order paid from a verified PaymentIntent.
 * Safe to call from the webhook and the confirm page at the same time.
 */
export async function finalizePaidOrder(
  orderId: string,
  pi: PaymentIntentLike
): Promise<{ order: OrderRow; newlyPaid: boolean }> {
  const order = await requireOrder(orderId);
  verifyPaymentIntentForOrder(pi, order);

  if (order.paid) {
    if (order.stripe_payment_intent_id && order.stripe_payment_intent_id !== pi.id) {
      // Two different successful payments for one order (e.g. two old tabs). Never silent.
      const { count } = await db()
        .from("order_status_log")
        .select("id", { count: "exact", head: true })
        .eq("order_id", orderId)
        .eq("status", "duplicate_payment")
        .eq("note", pi.id);
      if (!count) {
        console.error(`DUPLICATE PAYMENT on ${orderId}: ${pi.id} also succeeded — refund it in Stripe.`);
        await logStatus(orderId, "duplicate_payment", pi.id);
      }
    }
    await ensureConfirmationEmail(order);
    return { order, newlyPaid: false };
  }

  const { data, error } = await db()
    .from("orders")
    .update({ paid: true, stripe_payment_intent_id: pi.id, updated_at: new Date().toISOString() })
    .eq("id", orderId)
    .eq("paid", false)
    .select()
    .maybeSingle();
  if (error) {
    if (error.code === "23505") {
      throw new HttpError(409, "This payment is already linked to another order.", "PAYMENT_REUSED");
    }
    dbFail("finalize order", error);
  }

  if (!data) {
    // Lost the race: a concurrent call finalized it first. That call sends the email.
    const fresh = await requireOrder(orderId);
    if (!fresh.paid) throw new Error(`finalize race left ${orderId} unpaid`);
    return { order: fresh, newlyPaid: false };
  }

  const paidOrder = data as OrderRow;
  await logStatus(orderId, "paid", pi.id);
  await ensureConfirmationEmail(paidOrder);
  return { order: paidOrder, newlyPaid: true };
}

/** Stripe charge.refunded → a fully refunded order leaves the kitchen queue. */
export async function recordRefund(paymentIntentId: string, fullyRefunded: boolean, amountRefundedCents: number) {
  const client = db();
  const { data, error } = await client
    .from("orders")
    .select("*")
    .eq("stripe_payment_intent_id", paymentIntentId)
    .maybeSingle();
  if (error) dbFail("refund lookup", error);
  const order = data as OrderRow | null;
  if (!order) {
    // e.g. refunding a duplicate payment that isn't the order's recorded one — order stays active.
    console.warn(`Refund for ${paymentIntentId}: no order records this payment; nothing to cancel.`);
    return;
  }
  const note = `${paymentIntentId}:${amountRefundedCents}`;
  const { count } = await client
    .from("order_status_log")
    .select("id", { count: "exact", head: true })
    .eq("order_id", order.id)
    .eq("note", note);
  if (count) return; // already recorded this exact refund (webhook retry)

  if (fullyRefunded) {
    if (order.status !== "cancelled") {
      const { error: upErr } = await client
        .from("orders")
        .update({ status: "cancelled", updated_at: new Date().toISOString() })
        .eq("id", order.id);
      if (upErr) dbFail("cancel refunded order", upErr);
    }
    await logStatus(order.id, "refunded", note);
  } else {
    await logStatus(order.id, "partial_refund", note);
  }
}

// ── Admin ───────────────────────────────────────────────────

export async function updateOrderStatus(orderId: string, raw: unknown): Promise<OrderRow> {
  const { status } = parseOrThrow(statusSchema, raw);
  const order = await requireOrder(orderId);
  if (!order.paid) {
    throw new HttpError(409, "This order hasn't been paid, so it can't enter the kitchen queue.", "ORDER_UNPAID");
  }
  if (order.status === status) return order;

  const { data, error } = await db()
    .from("orders")
    .update({ status, updated_at: new Date().toISOString() })
    .eq("id", orderId)
    .select()
    .single();
  if (error) dbFail("update status", error);
  await logStatus(orderId, status, "admin");
  return data as OrderRow;
}

export async function setMenuAvailability(itemId: string, raw: unknown) {
  if (!isUuid(itemId)) throw new HttpError(404, "Menu item not found", "ITEM_NOT_FOUND");
  const { available } = parseOrThrow(availabilitySchema, raw);
  const { data, error } = await db()
    .from("menu_items")
    .update({ available, updated_at: new Date().toISOString() })
    .eq("id", itemId)
    .select()
    .maybeSingle();
  if (error) dbFail("update menu item", error);
  if (!data) throw new HttpError(404, "Menu item not found", "ITEM_NOT_FOUND");
  return data;
}

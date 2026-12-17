// End-to-end API tests: real Express app, in-memory Postgres stand-in
// (mirrors migration 004's constraints), and a fake Stripe.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

const h = vi.hoisted(() => {
  type Row = Record<string, any>;
  const tables: Record<string, Row[]> = { orders: [], menu_items: [], order_status_log: [] };
  let seq = 0;
  const uuid = () => `00000000-0000-4000-8000-${(++seq).toString(16).padStart(12, "0")}`;
  const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));
  const cents = (v: unknown) => Math.round(Number(v ?? 0) * 100);

  function check(table: string, next: Row, self: Row | null) {
    if (table !== "orders") return null;
    if (
      next.stripe_payment_intent_id &&
      tables.orders.some((o) => o !== self && o.stripe_payment_intent_id === next.stripe_payment_intent_id)
    ) return { code: "23505", message: "orders_stripe_payment_intent_unique" };
    if (next.fulfillment_type !== "pickup" || cents(next.delivery_fee) !== 0 || next.delivery_address != null)
      return { code: "23514", message: "orders_pickup_only" };
    if (cents(next.total) !== cents(next.subtotal) + cents(next.tax)) return { code: "23514", message: "orders_total_matches" };
    if (cents(next.total) < 50) return { code: "23514", message: "orders_total_min_charge" };
    if (!Array.isArray(next.items) || next.items.length < 1) return { code: "23514", message: "orders_items_nonempty" };
    if (!["received", "preparing", "ready", "delivered", "cancelled"].includes(next.status))
      return { code: "23514", message: "orders_status_check" };
    return null;
  }

  class Query {
    private filters: ((r: Row) => boolean)[] = [];
    private action: "select" | "insert" | "update" = "select";
    private payload: any;
    private returning = false;
    private head = false;
    private mode: "many" | "single" | "maybe" = "many";
    private orderCol?: string;
    private asc = true;
    private lim?: number;
    constructor(private table: string) {}
    select(_c?: string, opts?: { count?: string; head?: boolean }) { this.returning = true; this.head = Boolean(opts?.head); return this; }
    insert(rows: Row[]) { this.action = "insert"; this.payload = rows; return this; }
    update(patch: Row) { this.action = "update"; this.payload = patch; return this; }
    eq(c: string, v: unknown) { this.filters.push((r) => r[c] === v); return this; }
    in(c: string, vs: unknown[]) { this.filters.push((r) => vs.includes(r[c])); return this; }
    gte(c: string, v: any) { this.filters.push((r) => r[c] >= v); return this; }
    order(c: string, o?: { ascending?: boolean }) { this.orderCol = c; this.asc = o?.ascending ?? true; return this; }
    limit(n: number) { this.lim = n; return this; }
    single() { this.mode = "single"; return this; }
    maybeSingle() { this.mode = "maybe"; return this; }
    then(res: (v: any) => any, rej?: (e: any) => any) { return Promise.resolve().then(() => this.exec()).then(res, rej); }
    private shape(rows: Row[]) {
      if (this.mode === "single") return rows.length === 1 ? { data: rows[0], error: null } : { data: null, error: { code: "PGRST116", message: "not single" } };
      if (this.mode === "maybe") return rows.length <= 1 ? { data: rows[0] ?? null, error: null } : { data: null, error: { code: "PGRST116", message: "multiple" } };
      return { data: rows, error: null };
    }
    private exec(): any {
      const t = tables[this.table];
      const now = new Date().toISOString();
      if (this.action === "insert") {
        const rows = (this.payload as Row[]).map((r) =>
          this.table === "orders"
            ? { id: uuid(), created_at: now, updated_at: now, status: "received", paid: false, stripe_payment_intent_id: null, pickup_address_sent: false, delivery_fee: 0, delivery_address: null, ...clone(r) }
            : { id: uuid(), created_at: now, ...clone(r) }
        );
        for (const r of rows) { const err = check(this.table, r, null); if (err) return { data: null, error: err }; }
        t.push(...rows);
        return this.returning ? this.shape(clone(rows)) : { data: null, error: null };
      }
      let rows = t.filter((r) => this.filters.every((f) => f(r)));
      if (this.action === "update") {
        for (const r of rows) { const err = check(this.table, { ...r, ...this.payload }, r); if (err) return { data: null, error: err }; }
        rows.forEach((r) => Object.assign(r, clone(this.payload)));
        return this.returning ? this.shape(clone(rows)) : { data: null, error: null };
      }
      if (this.orderCol) { const c = this.orderCol; rows = [...rows].sort((a, b) => (a[c] < b[c] ? -1 : a[c] > b[c] ? 1 : 0) * (this.asc ? 1 : -1)); }
      if (this.lim !== undefined) rows = rows.slice(0, this.lim);
      if (this.head) return { data: null, error: null, count: rows.length };
      return this.shape(clone(rows));
    }
  }

  const intents = new Map<string, any>();
  const idem = new Map<string, string>();
  let piSeq = 0;
  const stripe = {
    paymentIntents: {
      retrieve: async (id: string) => {
        const pi = intents.get(id);
        if (!pi) { const e: any = new Error("No such payment_intent"); e.code = "resource_missing"; e.statusCode = 404; throw e; }
        return clone(pi);
      },
      create: async (params: any, opts?: { idempotencyKey?: string }) => {
        if (opts?.idempotencyKey && idem.has(opts.idempotencyKey)) return clone(intents.get(idem.get(opts.idempotencyKey)!));
        const id = `pi_test${String(++piSeq).padStart(8, "0")}`;
        const pi = { id, status: "requires_payment_method", amount: params.amount, amount_received: 0, currency: params.currency, metadata: params.metadata, client_secret: `${id}_secret_x` };
        intents.set(id, pi);
        if (opts?.idempotencyKey) idem.set(opts.idempotencyKey, id);
        return clone(pi);
      },
    },
    webhooks: {
      constructEvent: (raw: Buffer, sig: string, secret: string) => {
        if (sig !== "valid-signature" || secret !== "whsec_test") throw new Error("bad signature");
        return JSON.parse(raw.toString("utf8"));
      },
    },
  };

  const emails: string[] = [];
  const state = { emailFails: false };
  function reset() {
    for (const k of Object.keys(tables)) tables[k].length = 0;
    intents.clear(); idem.clear(); emails.length = 0; state.emailFails = false;
    tables.menu_items.push(
      { id: "178619cc-cecc-4982-a6e7-0e760e607705", name: "Paneer Tikka", price: 14.99, available: true },
      { id: "58af9a1e-9123-4460-a630-b05ad88da837", name: "Samosa (2 pcs)", price: 7.99, available: true },
      { id: "8424acdb-f864-431a-89d2-13999177d99f", name: "Hara Bhara Kabab", price: 12.99, available: false },
    );
  }
  return { tables, intents, emails, state, reset, stripe, db: { from: (t: string) => new Query(t) } };
});

vi.mock("./supabaseAdmin.js", () => ({ getSupabaseAdmin: () => h.db }));
vi.mock("./stripeClient.js", () => ({ getStripe: () => h.stripe }));
vi.mock("./email.js", () => ({
  isEmailConfigured: () => true,
  sendOrderConfirmationEmail: async (o: { id: string }) => {
    if (h.state.emailFails) throw new Error("resend down");
    h.emails.push(o.id);
    return true;
  },
}));

import { createApiApp } from "../app.js";

const PANEER = "178619cc-cecc-4982-a6e7-0e760e607705";
const SAMOSA = "58af9a1e-9123-4460-a630-b05ad88da837";
const KABAB = "8424acdb-f864-431a-89d2-13999177d99f";
const ADMIN = { "x-admin-token": "admin-secret-token" };
const customer = { customer_name: "Test Customer", customer_email: "test@example.com", customer_phone: "703-555-0123" };

let base = "";
let server: ReturnType<ReturnType<typeof createApiApp>["listen"]>;

beforeAll(async () => {
  process.env.ADMIN_TOKEN = "admin-secret-token";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
  server = createApiApp().listen(0);
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());
beforeEach(() => h.reset());

async function api(path: string, body?: unknown, headers: Record<string, string> = {}, method?: string) {
  const res = await fetch(base + path, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, body: json };
}

async function createOrder(items = [{ id: PANEER, qty: 1 }], extra: Record<string, unknown> = {}) {
  const r = await api("/api/orders", { ...customer, items, ...extra });
  expect(r.status).toBe(201);
  return r.body.orderId as string;
}

async function startPayment(orderId: string) {
  const r = await api("/api/stripe/create-payment-intent", { orderId });
  expect(r.status).toBe(200);
  return r.body as { paymentIntentId: string; clientSecret: string; amount: number };
}

function succeed(piId: string, overrides: Record<string, unknown> = {}) {
  const pi = h.intents.get(piId);
  Object.assign(pi, { status: "succeeded", amount_received: pi.amount }, overrides);
}

const order = (id: string) => h.tables.orders.find((o) => o.id === id)!;

describe("pickup-only", () => {
  it("rejects delivery orders and writes nothing", async () => {
    const r = await api("/api/orders", { ...customer, items: [{ id: PANEER, qty: 1 }], fulfillment_type: "delivery" });
    expect(r).toMatchObject({ status: 400, body: { code: "PICKUP_ONLY" } });
    expect(h.tables.orders).toHaveLength(0);
  });
  it("ignores smuggled delivery fields on pickup orders", async () => {
    const id = await createOrder([{ id: PANEER, qty: 1 }], { delivery_fee: 99, delivery_address: { address: "x" } });
    expect(order(id)).toMatchObject({ fulfillment_type: "pickup", delivery_fee: 0, delivery_address: null });
  });
  it("delivery endpoints are gone", async () => {
    expect((await api("/api/delivery/quote", { dropoff: {} })).status).toBe(410);
    expect((await api("/api/delivery/status", { deliveryId: "x" })).status).toBe(410);
  });
});

describe("pricing integrity", () => {
  it("prices from the DB, ignoring client prices and totals", async () => {
    const r = await api("/api/orders", { ...customer, items: [{ id: PANEER, qty: 2, price: 0.01 }], total: 0.02, subtotal: 0.01 });
    expect(r.status).toBe(201);
    expect(order(r.body.orderId)).toMatchObject({ subtotal: 29.98, tax: 2.55, total: 32.53, paid: false });
  });
  it("detects price drift against what the customer saw (no row written)", async () => {
    const r = await api("/api/orders", { ...customer, items: [{ id: PANEER, qty: 1 }], client_total: 1.0 });
    expect(r).toMatchObject({ status: 409, body: { code: "PRICES_CHANGED", total: 16.26 } });
    expect(r.body.prices[PANEER]).toBe(14.99);
    expect(h.tables.orders).toHaveLength(0);
  });
  it("accepts the customer's total when it matches", async () => {
    expect((await api("/api/orders", { ...customer, items: [{ id: PANEER, qty: 1 }], client_total: 16.26 })).status).toBe(201);
  });
  it("tells the cart which sold-out / stale items to drop", async () => {
    const r = await api("/api/orders", { ...customer, items: [{ id: KABAB, qty: 1 }, { id: "app-1", qty: 1 }, { id: PANEER, qty: 1 }] });
    expect(r).toMatchObject({ status: 409, body: { code: "CART_CHANGED" } });
    expect(r.body.removeIds.sort()).toEqual(["app-1", KABAB].sort());
  });
  it("rejects empty carts, bad quantities and bad contact details", async () => {
    expect((await api("/api/orders", { ...customer, items: [] })).status).toBe(400);
    expect((await api("/api/orders", { ...customer, items: [{ id: PANEER, qty: -1 }] })).status).toBe(400);
    expect((await api("/api/orders", { ...customer, customer_email: "nope", items: [{ id: PANEER, qty: 1 }] })).status).toBe(400);
    expect(h.tables.orders).toHaveLength(0);
  });
  it("throttles runaway unpaid checkouts per email", async () => {
    for (let i = 0; i < 8; i++) await createOrder();
    const r = await api("/api/orders", { ...customer, items: [{ id: PANEER, qty: 1 }] });
    expect(r).toMatchObject({ status: 429, body: { code: "RATE_LIMITED" } });
  });
});

describe("payments", () => {
  it("charges the stored order total, not a client amount, and reuses one PaymentIntent", async () => {
    const id = await createOrder();
    const a = await api("/api/stripe/create-payment-intent", { orderId: id, amount: 0.5 });
    const b = await api("/api/stripe/create-payment-intent", { orderId: id });
    expect(a.body.amount).toBe(16.26);
    expect(h.intents.get(a.body.paymentIntentId).amount).toBe(1626);
    expect(b.body.paymentIntentId).toBe(a.body.paymentIntentId);
    expect(h.intents.size).toBe(1);
    expect(order(id).stripe_payment_intent_id).toBe(a.body.paymentIntentId);
  });

  it("CRITICAL: /confirm without a payment can no longer mark an order paid", async () => {
    const id = await createOrder();
    const r = await api(`/api/orders/${id}/confirm`, {});
    expect(r.status).toBe(400);
    expect(order(id).paid).toBe(false);
  });

  it("rejects unknown, unfinished and foreign payments", async () => {
    const cheap = await createOrder([{ id: SAMOSA, qty: 1 }]);
    const pricey = await createOrder([{ id: PANEER, qty: 3 }]);
    const cheapPi = (await startPayment(cheap)).paymentIntentId;
    const priceyPi = (await startPayment(pricey)).paymentIntentId;

    expect((await api(`/api/orders/${pricey}/confirm`, { paymentIntentId: "pi_doesnotexist1" })).status).toBe(400);
    expect((await api(`/api/orders/${pricey}/confirm`, { paymentIntentId: priceyPi })).body.code).toBe("PAYMENT_INCOMPLETE");

    succeed(cheapPi); // pay the cheap order, then try to replay it on the expensive one
    const replay = await api(`/api/orders/${pricey}/confirm`, { paymentIntentId: cheapPi });
    expect(replay).toMatchObject({ status: 409, body: { code: "PAYMENT_MISMATCH" } });
    expect(order(pricey).paid).toBe(false);
  });

  it("rejects an underpaid PaymentIntent even if it claims this order", async () => {
    const id = await createOrder();
    const { paymentIntentId } = await startPayment(id);
    succeed(paymentIntentId, { amount_received: 50 });
    const r = await api(`/api/orders/${id}/confirm`, { paymentIntentId });
    expect(r).toMatchObject({ status: 409, body: { code: "PAYMENT_MISMATCH" } });
    expect(order(id).paid).toBe(false);
  });

  it("processing payments wait (202) instead of confirming", async () => {
    const id = await createOrder();
    const { paymentIntentId } = await startPayment(id);
    h.intents.get(paymentIntentId).status = "processing";
    const r = await api(`/api/orders/${id}/confirm`, { paymentIntentId });
    expect(r).toMatchObject({ status: 202, body: { pending: true } });
    expect(order(id).paid).toBe(false);
  });

  it("confirms a real payment once; repeat calls are no-ops; email exactly once", async () => {
    const id = await createOrder();
    const { paymentIntentId } = await startPayment(id);
    succeed(paymentIntentId);
    const first = await api(`/api/orders/${id}/confirm`, { paymentIntentId });
    const second = await api(`/api/orders/${id}/confirm`, { paymentIntentId });
    expect(first.body.paid).toBe(true);
    expect(second.body.paid).toBe(true);
    expect(h.emails).toEqual([id]);
    expect(h.tables.order_status_log.filter((l) => l.status === "paid")).toHaveLength(1);
    expect((await api("/api/stripe/create-payment-intent", { orderId: id })).body.code).toBe("ALREADY_PAID");
  });

  it("webhook + confirm page racing finalize the order exactly once", async () => {
    const id = await createOrder();
    const { paymentIntentId } = await startPayment(id);
    succeed(paymentIntentId);
    const event = JSON.stringify({ id: "evt_1", type: "payment_intent.succeeded", data: { object: h.intents.get(paymentIntentId) } });
    const results = await Promise.all([
      api("/api/stripe/webhook", event, { "stripe-signature": "valid-signature" }),
      api(`/api/orders/${id}/confirm`, { paymentIntentId }),
      api(`/api/orders/${id}/confirm`, { paymentIntentId }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(order(id).paid).toBe(true);
    expect(h.emails).toEqual([id]);
    expect(h.tables.order_status_log.filter((l) => l.status === "paid")).toHaveLength(1);
  });

  it("a failed confirmation email is retried on the next call, then never re-sent", async () => {
    const id = await createOrder();
    const { paymentIntentId } = await startPayment(id);
    succeed(paymentIntentId);
    h.state.emailFails = true;
    await api(`/api/orders/${id}/confirm`, { paymentIntentId });
    expect(order(id)).toMatchObject({ paid: true, pickup_address_sent: false });
    h.state.emailFails = false;
    await api(`/api/orders/${id}/confirm`, { paymentIntentId });
    await api(`/api/orders/${id}/confirm`, { paymentIntentId });
    expect(h.emails).toEqual([id]);
    expect(order(id).pickup_address_sent).toBe(true);
  });
});

describe("stripe webhook", () => {
  it("rejects bad signatures", async () => {
    const r = await api("/api/stripe/webhook", JSON.stringify({ type: "payment_intent.succeeded" }), { "stripe-signature": "forged" });
    expect(r.status).toBe(400);
  });
  it("acks (no infinite retries) for payments that don't match any order", async () => {
    const event = { id: "evt_2", type: "payment_intent.succeeded", data: { object: { id: "pi_orphan123456", status: "succeeded", amount: 100, amount_received: 100, currency: "usd", metadata: { orderId: "99999999-9999-4999-8999-999999999999" } } } };
    const r = await api("/api/stripe/webhook", JSON.stringify(event), { "stripe-signature": "valid-signature" });
    expect(r).toMatchObject({ status: 200, body: { ignored: "ORDER_NOT_FOUND" } });
  });
  it("a full refund cancels the order (once, even if Stripe retries)", async () => {
    const id = await createOrder();
    const { paymentIntentId } = await startPayment(id);
    succeed(paymentIntentId);
    await api(`/api/orders/${id}/confirm`, { paymentIntentId });
    const refund = JSON.stringify({ id: "evt_3", type: "charge.refunded", data: { object: { payment_intent: paymentIntentId, refunded: true, amount_refunded: 1626 } } });
    await api("/api/stripe/webhook", refund, { "stripe-signature": "valid-signature" });
    await api("/api/stripe/webhook", refund, { "stripe-signature": "valid-signature" });
    expect(order(id).status).toBe("cancelled");
    expect(h.tables.order_status_log.filter((l) => l.status === "refunded")).toHaveLength(1);
  });
});

describe("public order view", () => {
  it("404s malformed and unknown ids instead of 500", async () => {
    expect((await api("/api/orders/not-a-uuid")).status).toBe(404);
    expect((await api("/api/orders/VF-1A2B3C4D")).status).toBe(404);
    expect((await api("/api/orders/11111111-1111-4111-8111-111111111111")).status).toBe(404);
  });
  it("hides phone, payment ids and full email", async () => {
    const id = await createOrder();
    const r = await api(`/api/orders/${id}`);
    expect(r.status).toBe(200);
    expect(r.body).not.toHaveProperty("customer_phone");
    expect(r.body).not.toHaveProperty("stripe_payment_intent_id");
    expect(r.body).not.toHaveProperty("customer_name");
    expect(r.body.customer_email).toBe("te***@example.com");
  });
});

describe("admin", () => {
  it("requires the exact token", async () => {
    expect((await api("/api/admin/orders")).status).toBe(401);
    expect((await api("/api/admin/orders", undefined, { "x-admin-token": "admin-secret-toke" })).status).toBe(401);
    expect((await api("/api/admin/orders", undefined, ADMIN)).status).toBe(200);
  });
  it("kitchen queue shows only paid orders", async () => {
    const unpaid = await createOrder();
    const paid = await createOrder([{ id: SAMOSA, qty: 2 }]);
    const { paymentIntentId } = await startPayment(paid);
    succeed(paymentIntentId);
    await api(`/api/orders/${paid}/confirm`, { paymentIntentId });
    const r = await api("/api/admin/orders", undefined, ADMIN);
    expect(r.body.map((o: any) => o.id)).toEqual([paid]);
    expect(r.body.map((o: any) => o.id)).not.toContain(unpaid);
  });
  it("validates status changes (pickup flow, paid orders only)", async () => {
    const id = await createOrder();
    expect((await api(`/api/admin/orders/${id}/status`, { status: "preparing" }, ADMIN)).body.code).toBe("ORDER_UNPAID");
    const { paymentIntentId } = await startPayment(id);
    succeed(paymentIntentId);
    await api(`/api/orders/${id}/confirm`, { paymentIntentId });
    expect((await api(`/api/admin/orders/${id}/status`, { status: "out_for_delivery" }, ADMIN)).status).toBe(400);
    expect((await api(`/api/admin/orders/${id}/status`, { status: "bogus" }, ADMIN)).status).toBe(400);
    expect((await api(`/api/admin/orders/${id}/status`, { status: "ready" }, ADMIN)).body.status).toBe("ready");
    expect((await api(`/api/admin/orders/not-a-uuid/status`, { status: "ready" }, ADMIN)).status).toBe(404);
  });
  it("menu availability needs a real boolean", async () => {
    expect((await api(`/api/admin/menu/${PANEER}/availability`, { available: "false" }, ADMIN)).status).toBe(400);
    expect((await api(`/api/admin/menu/${PANEER}/availability`, { available: false }, ADMIN)).body.available).toBe(false);
    expect((await api(`/api/admin/menu/11111111-1111-4111-8111-111111111111/availability`, { available: true }, ADMIN)).status).toBe(404);
  });
});

describe("plumbing", () => {
  it("bad JSON, unknown routes and health are all JSON", async () => {
    expect(await api("/api/orders", "{not json")).toMatchObject({ status: 400, body: { error: "Invalid JSON body" } });
    expect(await api("/api/nope")).toMatchObject({ status: 404, body: { error: "Not found" } });
    expect((await api("/api/health")).body).toMatchObject({ ok: true, fulfillment: "pickup-only" });
  });
  it("internal errors never leak details", async () => {
    const spy = vi.spyOn(h.db, "from").mockImplementationOnce(() => { throw new Error("connection string postgres://secret"); });
    const r = await api(`/api/orders/11111111-1111-4111-8111-111111111111`);
    spy.mockRestore();
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toContain("secret");
  });
});

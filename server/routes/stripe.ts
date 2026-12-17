// =============================================================
// VISHVA FOODS — Stripe API routes
// POST /api/stripe/create-payment-intent  { orderId }
//   Amount comes from the stored order (server-priced), never the
//   browser. One PaymentIntent per order: reused while still
//   payable; idempotency keys stop double-click duplicates.
// POST /api/stripe/webhook  (raw body — mounted in app.ts)
//   payment_intent.succeeded → finalize; charge.refunded → cancel.
//   Transient failures return 500 so Stripe retries; permanent
//   ones (unknown order, amount mismatch) are logged and acked.
// =============================================================
import express, { type Request, type Response } from "express";
import { getStripe } from "../lib/stripeClient.js";
import {
  finalizePaidOrder,
  recordRefund,
  requireOrder,
  savePaymentIntentId,
} from "../lib/orders.js";
import { HttpError, sendError } from "../lib/httpError.js";
import { CURRENCY, STRIPE_MIN_CHARGE_CENTS, fromCents, isUuid, shortOrderId, toCents } from "../lib/config.js";
import {
  REUSABLE_PI_STATUSES,
  isStripeMissingResource,
  paymentIntentBelongsTo,
  type PaymentIntentLike,
} from "../lib/payments.js";

const router = express.Router();

router.post("/create-payment-intent", async (req: Request, res: Response) => {
  try {
    const stripe = getStripe();
    if (!stripe) throw new HttpError(503, "Payments are not configured.", "NOT_CONFIGURED");

    const orderId = req.body?.orderId;
    if (!isUuid(orderId)) throw new HttpError(404, "Order not found", "ORDER_NOT_FOUND");
    const order = await requireOrder(orderId);

    if (order.paid) throw new HttpError(409, "This order is already paid.", "ALREADY_PAID");
    if (order.status === "cancelled") {
      throw new HttpError(409, "This order was cancelled. Please start a new order.", "ORDER_CANCELLED");
    }
    const amount = toCents(order.total);
    if (amount < STRIPE_MIN_CHARGE_CENTS) {
      throw new HttpError(400, "Order total is below the $0.50 card minimum.", "BELOW_MINIMUM");
    }

    let reusable: { id: string; client_secret: string | null } | null = null;
    if (order.stripe_payment_intent_id) {
      try {
        const existing = await stripe.paymentIntents.retrieve(order.stripe_payment_intent_id);
        if (paymentIntentBelongsTo(existing, order.id) && existing.amount === amount) {
          if (existing.status === "succeeded") {
            await finalizePaidOrder(order.id, existing);
            throw new HttpError(409, "This order is already paid.", "ALREADY_PAID");
          }
          if (existing.status === "processing") {
            throw new HttpError(409, "Your payment for this order is still processing.", "PAYMENT_PROCESSING");
          }
          if (REUSABLE_PI_STATUSES.has(existing.status)) reusable = existing;
          // canceled → fall through and create a fresh one
        }
      } catch (e) {
        if (e instanceof HttpError) throw e;
        if (!isStripeMissingResource(e)) throw e; // e.g. test-mode id after switching to live keys → create new
      }
    }

    let pi = reusable;
    if (!pi) {
      const idempotencyKey = order.stripe_payment_intent_id
        ? `vf-order-${order.id}-after-${order.stripe_payment_intent_id}`
        : `vf-order-${order.id}`;
      pi = await stripe.paymentIntents.create(
        {
          amount,
          currency: CURRENCY,
          automatic_payment_methods: { enabled: true },
          receipt_email: order.customer_email,
          description: `Vishva Foods order ${shortOrderId(order.id)}`,
          metadata: { orderId: order.id, shortId: shortOrderId(order.id) },
        },
        { idempotencyKey }
      );
      await savePaymentIntentId(order.id, pi.id);
    }

    res.json({ clientSecret: pi.client_secret, paymentIntentId: pi.id, amount: fromCents(amount) });
  } catch (err) {
    sendError(res, err, "create-payment-intent");
  }
});

// NOTE: needs the RAW body; mounted with express.raw() in app.ts BEFORE the JSON parser.
export async function stripeWebhookHandler(req: Request, res: Response) {
  const stripe = getStripe();
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!stripe || !secret) return res.status(503).json({ error: "Webhook not configured" });

  const signature = req.headers["stripe-signature"];
  if (typeof signature !== "string") return res.status(400).json({ error: "Missing signature" });

  const raw = Buffer.isBuffer(req.body) ? req.body : typeof req.body === "string" ? Buffer.from(req.body) : null;
  if (!raw) {
    console.error("Stripe webhook: raw body unavailable (it was parsed before verification).");
    return res.status(400).json({ error: "Raw body required" });
  }

  let event;
  try {
    event = stripe.webhooks.constructEvent(raw, signature, secret);
  } catch {
    return res.status(400).json({ error: "Invalid signature" });
  }

  try {
    switch (event.type) {
      case "payment_intent.succeeded": {
        const pi = event.data.object as unknown as PaymentIntentLike;
        const orderId = pi.metadata?.orderId;
        if (orderId) await finalizePaidOrder(orderId, pi);
        break;
      }
      case "charge.refunded": {
        const charge = event.data.object as unknown as {
          payment_intent: string | { id: string } | null;
          refunded: boolean;
          amount_refunded: number;
        };
        const piId = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id;
        if (piId) await recordRefund(piId, charge.refunded, charge.amount_refunded);
        break;
      }
      case "payment_intent.payment_failed": {
        const pi = event.data.object as unknown as PaymentIntentLike;
        console.warn(`Payment failed: ${pi.id} (order ${pi.metadata?.orderId ?? "?"})`);
        break;
      }
      default:
        break;
    }
    return res.json({ received: true });
  } catch (err) {
    if (err instanceof HttpError && err.status < 500) {
      // Permanent: retrying won't help (unknown order, amount mismatch, …). Log loudly, ack.
      console.error(`Stripe webhook ${event.type} ${event.id} not applied: ${err.message}`);
      return res.json({ received: true, ignored: err.code });
    }
    console.error(`Stripe webhook ${event.type} ${event.id} failed (Stripe will retry):`, err);
    return res.status(500).json({ error: "Temporary failure" });
  }
}

export default router;

// =============================================================
// VISHVA FOODS — Orders API routes
// POST /api/orders                    → create pending pickup order (server-priced)
// GET  /api/orders/:id                → public, PII-minimized order view
// POST /api/orders/:id/confirm        → finalize from a VERIFIED PaymentIntent
// GET  /api/admin/orders              → paid orders (admin token)
// POST /api/admin/orders/:id/status   → update status (admin token)
// POST /api/admin/menu/:id/availability → toggle dish (admin token)
// =============================================================
import express, { type Request, type Response } from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  createPendingOrder,
  finalizePaidOrder,
  listPaidOrders,
  requireOrder,
  setMenuAvailability,
  toPublicOrder,
  updateOrderStatus,
} from "../lib/orders.js";
import { getStripe } from "../lib/stripeClient.js";
import { HttpError, sendError } from "../lib/httpError.js";
import { isUuid } from "../lib/config.js";
import { confirmSchema, parseOrThrow } from "../lib/validation.js";
import { isStripeMissingResource, paymentIntentBelongsTo } from "../lib/payments.js";

const router = express.Router();

function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

function requireAdmin(req: Request, res: Response): boolean {
  const expected = process.env.ADMIN_TOKEN;
  if (!expected) {
    res.status(503).json({ error: "Admin is not configured (set ADMIN_TOKEN on the server)." });
    return false;
  }
  const got = req.headers["x-admin-token"];
  if (typeof got !== "string" || !safeEqual(got, expected)) {
    res.status(401).json({ error: "Unauthorized" });
    return false;
  }
  return true;
}

function orderIdParam(req: Request): string {
  const id = req.params.id;
  if (!isUuid(id)) throw new HttpError(404, "Order not found", "ORDER_NOT_FOUND");
  return id;
}

router.post("/orders", async (req: Request, res: Response) => {
  try {
    if (!getStripe()) {
      throw new HttpError(503, "Online payments are temporarily unavailable. Please try again shortly.", "NOT_CONFIGURED");
    }
    const order = await createPendingOrder(req.body);
    res.status(201).json({ orderId: order.id, order: toPublicOrder(order) });
  } catch (err) {
    sendError(res, err, "create-order");
  }
});

router.get("/orders/:id", async (req: Request, res: Response) => {
  try {
    const order = await requireOrder(orderIdParam(req));
    res.json(toPublicOrder(order));
  } catch (err) {
    sendError(res, err, "get-order");
  }
});

// Confirm-page fallback (the webhook is the primary path). Requires a real,
// succeeded PaymentIntent created for THIS order for exactly its total.
router.post("/orders/:id/confirm", async (req: Request, res: Response) => {
  try {
    const id = orderIdParam(req);
    const { paymentIntentId } = parseOrThrow(confirmSchema, req.body);
    const stripe = getStripe();
    if (!stripe) throw new HttpError(503, "Payments are not configured.", "NOT_CONFIGURED");

    let pi;
    try {
      pi = await stripe.paymentIntents.retrieve(paymentIntentId);
    } catch (e) {
      if (isStripeMissingResource(e)) throw new HttpError(400, "Unknown payment reference.", "PAYMENT_NOT_FOUND");
      throw e;
    }
    if (!paymentIntentBelongsTo(pi, id)) {
      throw new HttpError(409, "This payment does not belong to this order.", "PAYMENT_MISMATCH");
    }
    if (pi.status === "processing") {
      const order = await requireOrder(id);
      return res.status(202).json({ pending: true, order: toPublicOrder(order) });
    }
    if (pi.status !== "succeeded") {
      throw new HttpError(409, "Your payment didn't go through. You haven't been charged.", "PAYMENT_INCOMPLETE");
    }
    const { order } = await finalizePaidOrder(id, pi);
    res.json(toPublicOrder(order));
  } catch (err) {
    sendError(res, err, "confirm-order");
  }
});

router.get("/admin/orders", async (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  try {
    res.json(await listPaidOrders(100));
  } catch (err) {
    sendError(res, err, "admin-list");
  }
});

router.post("/admin/orders/:id/status", async (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  try {
    res.json(await updateOrderStatus(orderIdParam(req), req.body));
  } catch (err) {
    sendError(res, err, "admin-status");
  }
});

router.post("/admin/menu/:id/availability", async (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  try {
    res.json(await setMenuAvailability(req.params.id, req.body));
  } catch (err) {
    sendError(res, err, "admin-availability");
  }
});

export default router;

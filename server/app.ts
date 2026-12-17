// =============================================================
// VISHVA FOODS — API app factory
// Shared by server/index.ts (local / Render / Railway) and
// api/index.ts (Vercel serverless). The Stripe webhook's raw-body
// route is registered BEFORE the JSON parser. Every /api response
// is JSON — including bad JSON, oversized bodies and unknown routes.
// =============================================================
import express, { type NextFunction, type Request, type Response } from "express";
import stripeRouter, { stripeWebhookHandler } from "./routes/stripe.js";
import deliveryRouter from "./routes/delivery.js";
import ordersRouter from "./routes/orders.js";
import { FULFILLMENT_MODE } from "./lib/config.js";

export function createApiApp() {
  const app = express();
  app.disable("x-powered-by");

  // Stripe webhook needs the raw body for signature verification.
  app.post("/api/stripe/webhook", express.raw({ type: "application/json", limit: "1mb" }), stripeWebhookHandler);

  app.use("/api", express.json({ limit: "100kb" }));
  app.use("/api", (_req: Request, res: Response, next: NextFunction) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  app.use("/api/stripe", stripeRouter);
  app.use("/api/delivery", deliveryRouter);
  app.use("/api", ordersRouter);

  app.get("/api/health", (_req, res) => {
    res.json({
      ok: true,
      fulfillment: `${FULFILLMENT_MODE}-only`,
      stripe: Boolean(process.env.STRIPE_SECRET_KEY),
      stripeWebhook: Boolean(process.env.STRIPE_WEBHOOK_SECRET),
      supabase: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY),
      email: Boolean(process.env.RESEND_API_KEY),
      admin: Boolean(process.env.ADMIN_TOKEN),
    });
  });

  // Unknown API route → JSON 404 (never the SPA's index.html).
  app.use("/api", (_req: Request, res: Response) => {
    res.status(404).json({ error: "Not found" });
  });

  // Body-parser and any other uncaught errors → JSON.
  app.use((err: any, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent || !req.originalUrl.startsWith("/api")) return next(err);
    if (err?.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid JSON body" });
    if (err?.type === "entity.too.large") return res.status(413).json({ error: "Request too large" });
    console.error("Unhandled API error:", err);
    return res.status(500).json({ error: "Something went wrong on our side. Please try again." });
  });

  return app;
}

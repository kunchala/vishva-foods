// =============================================================
// VISHVA FOODS — Delivery API routes (DISABLED: pickup-only)
// Every delivery endpoint answers 410 Gone. The DoorDash/Uber
// provider code is kept in server/lib/delivery for later, but
// nothing imports it, so it can't be reached in production.
// =============================================================
import express, { type Request, type Response } from "express";

const router = express.Router();

router.use((_req: Request, res: Response) => {
  res.status(410).json({ error: "Delivery isn't available — Vishva Foods is pickup-only.", code: "PICKUP_ONLY" });
});

export default router;

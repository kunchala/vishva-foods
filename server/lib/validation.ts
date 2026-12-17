// =============================================================
// VISHVA FOODS — Request validation (zod)
// Everything arriving from the browser is untrusted. Schemas strip
// unknown keys, so client-sent prices/totals/statuses never reach
// the database. Messages are written to be shown to customers.
// =============================================================
import { z } from "zod";
import { ADMIN_STATUSES, MAX_LINE_ITEMS, MAX_QTY_PER_ITEM } from "./config.js";
import { HttpError } from "./httpError.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export const createOrderSchema = z.object({
  customer_name: z.string().trim().min(1, "Please enter your name").max(100, "Name is too long"),
  customer_email: z
    .string()
    .trim()
    .toLowerCase()
    .max(254, "Email is too long")
    .regex(EMAIL_RE, "Please enter a valid email address"),
  customer_phone: z
    .string()
    .trim()
    .max(30, "Phone number is too long")
    .refine((v) => {
      const digits = v.replace(/\D/g, "");
      return digits.length >= 10 && digits.length <= 15;
    }, "Please enter a valid phone number"),
  items: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(64),
        qty: z
          .number()
          .int("Quantities must be whole numbers")
          .min(1, "Quantities must be at least 1")
          .max(MAX_QTY_PER_ITEM, `Maximum ${MAX_QTY_PER_ITEM} of any one dish`),
      })
    )
    .min(1, "Your cart is empty")
    .max(MAX_LINE_ITEMS, "Too many different dishes in one order"),
  fulfillment_type: z.string().optional(),
  // What the customer saw. Only used to detect price drift — never charged.
  client_total: z.number().nonnegative().optional(),
});
export type CreateOrderInput = z.infer<typeof createOrderSchema>;

export const statusSchema = z.object({
  status: z.enum(ADMIN_STATUSES, { message: "Invalid status" }),
});

export const availabilitySchema = z.object({
  available: z.boolean({ message: "available must be true or false" }),
});

export const confirmSchema = z.object({
  paymentIntentId: z
    .string({ message: "Missing payment reference" })
    .regex(/^pi_[A-Za-z0-9]{8,}$/, "Invalid payment reference"),
});

const FIELD_LABELS: Record<string, string> = {
  customer_name: "name",
  customer_email: "email",
  customer_phone: "phone number",
  items: "cart items",
  status: "status",
  available: "availability",
  paymentIntentId: "payment reference",
};

export function parseOrThrow<S extends z.ZodType>(schema: S, data: unknown): z.infer<S> {
  const result = schema.safeParse(data ?? {});
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const field = FIELD_LABELS[String(issue?.path?.[0] ?? "")] ?? "request";
  // Prefer our own customer-facing messages; replace zod's generic ones.
  const generic = !issue?.message || /^Invalid (input|option)/.test(issue.message);
  const message = generic ? `Missing or invalid ${field}` : issue.message;
  throw new HttpError(400, message, "INVALID_REQUEST");
}

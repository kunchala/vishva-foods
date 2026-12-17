// =============================================================
// VISHVA FOODS — Email sending (server)
// Wraps Resend + the React Email template. Returns true only when
// Resend accepted the message, so callers can retry on failure.
// Awaited by the caller (never fire-and-forget): on serverless
// hosts un-awaited work can be frozen after the response is sent.
// =============================================================
import { Resend } from "resend";

interface EmailOrder {
  id: string;
  customer_name: string;
  customer_email: string;
  items: Array<{ name: string; qty: number; price: number }>;
  subtotal: number | string;
  tax: number | string;
  delivery_fee: number | string | null;
  total: number | string;
  fulfillment_type: "pickup" | "delivery";
}

export function isEmailConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY);
}

export async function sendOrderConfirmationEmail(order: EmailOrder): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.warn("RESEND_API_KEY not set — skipping confirmation email.");
    return false;
  }
  const resend = new Resend(apiKey);
  const from = process.env.EMAIL_FROM || "Vishva Foods <orders@vishvaindianfoods.com>";

  const { default: OrderConfirmationEmail } = await import("../emails/OrderConfirmation.js");
  const element = OrderConfirmationEmail({
    orderId: order.id,
    customerName: order.customer_name,
    items: order.items.map((i) => ({ name: i.name, qty: i.qty, price: Number(i.price) })),
    subtotal: Number(order.subtotal),
    tax: Number(order.tax),
    deliveryFee: Number(order.delivery_fee ?? 0),
    total: Number(order.total),
    fulfillmentType: "pickup",
    pickupAddress: process.env.RESTAURANT_PICKUP_ADDRESS || "Address sent separately",
    deliveryAddress: undefined,
    estimatedTime: "Ready in 25–35 min",
  });

  const result = await resend.emails.send({
    from,
    to: order.customer_email,
    subject: `Order confirmed — Vishva Foods #${order.id.slice(0, 8).toUpperCase()}`,
    react: element as any,
  });

  if (result.error) {
    console.error(`Resend rejected confirmation for ${order.id}:`, result.error.message);
    return false;
  }
  return true;
}

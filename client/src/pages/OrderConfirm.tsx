// =============================================================
// VISHVA FOODS — Order Confirmation (PICKUP ONLY)
// Reads Stripe's redirect params and asks the server to finalize.
// Only a server-verified payment shows "Order confirmed!":
//   paid        → confirmed (cart cleared)
//   processing  → waits, polling until the payment settles
//   failed      → "payment didn't go through", cart kept
//   not found   → clear error
// =============================================================
import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "wouter";
import { motion } from "framer-motion";
import { CheckCircle2, MapPin, Mail, ArrowRight, Loader2, AlertCircle, XCircle } from "lucide-react";
import { useCart } from "@/contexts/CartContext";

interface PublicOrder {
  id: string;
  customer_email: string;
  total: number;
  status: string;
  paid: boolean;
}

type ViewState = "loading" | "paid" | "processing" | "failed" | "notfound" | "error";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export default function OrderConfirmPage() {
  const params = useParams<{ orderId: string }>();
  const orderId = params.orderId ?? "";
  const { clearCart } = useCart();

  const [order, setOrder] = useState<PublicOrder | null>(null);
  const [view, setView] = useState<ViewState>("loading");
  const cleared = useRef(false);

  useEffect(() => {
    let cancelled = false;

    const markPaid = (o: PublicOrder) => {
      if (cancelled) return;
      setOrder(o);
      setView("paid");
      if (!cleared.current) {
        cleared.current = true;
        clearCart();
      }
    };

    async function fetchOrder(): Promise<PublicOrder | "notfound" | null> {
      try {
        const res = await fetch(`/api/orders/${orderId}`);
        if (res.status === 404) return "notfound";
        if (!res.ok) return null;
        return (await res.json()) as PublicOrder;
      } catch {
        return null;
      }
    }

    async function run() {
      const url = new URL(window.location.href);
      const paymentIntentId = url.searchParams.get("payment_intent");
      const redirectStatus = url.searchParams.get("redirect_status");

      // 1) Ask the server to verify + finalize (no-op if the webhook already did).
      if (paymentIntentId) {
        try {
          const res = await fetch(`/api/orders/${orderId}/confirm`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ paymentIntentId }),
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok && data.paid) return markPaid(data as PublicOrder);
          if (res.status === 202 && !cancelled) setView("processing");
          else if (data.code === "PAYMENT_INCOMPLETE" && !cancelled) return setView("failed");
          else if (res.status === 404 && !cancelled) return setView("notfound");
        } catch {
          /* fall through to polling the order */
        }
      }

      // 2) Poll the order (covers "processing" and webhook-first finalization).
      const attempts = redirectStatus === "processing" ? 20 : 5;
      for (let i = 0; i < attempts && !cancelled; i++) {
        const o = await fetchOrder();
        if (o === "notfound") return !cancelled && setView("notfound");
        if (o && o.paid) return markPaid(o);
        if (o && !cancelled) setOrder(o);
        await sleep(i < 3 ? 1500 : 3000);
      }

      if (cancelled) return;
      if (redirectStatus === "processing") setView("processing");
      else if (redirectStatus === "failed" || redirectStatus === "requires_payment_method") setView("failed");
      else if (!paymentIntentId) setView("failed"); // opened directly, never paid
      else setView("error");
    }

    run();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderId]);

  const shortId = orderId ? `VF-${orderId.slice(0, 8).toUpperCase()}` : "VF-ORDER";

  if (view === "loading") {
    return (
      <main className="min-h-screen bg-[#FEF6E8] pt-24 pb-16 flex items-center justify-center">
        <div className="text-center">
          <Loader2 className="w-8 h-8 text-[#7B2D2D] animate-spin mx-auto mb-3" />
          <p className="text-[#1A0A00]/60">Confirming your payment…</p>
        </div>
      </main>
    );
  }

  if (view !== "paid") {
    const copy: Record<Exclude<ViewState, "loading" | "paid">, { title: string; body: string; icon: React.ReactNode }> = {
      processing: {
        title: "Payment processing",
        body: "Your bank is still confirming the payment. This page will update on its own — you'll also get an email once it's confirmed.",
        icon: <Loader2 className="w-8 h-8 text-[#B45309] animate-spin" />,
      },
      failed: {
        title: "Payment didn't go through",
        body: "You haven't been charged. Your cart is still saved — head back to checkout to try again.",
        icon: <XCircle className="w-8 h-8 text-[#B45309]" />,
      },
      notfound: {
        title: "We couldn't find this order",
        body: "Please use the link from your confirmation email, or contact us if you were charged.",
        icon: <AlertCircle className="w-8 h-8 text-[#B45309]" />,
      },
      error: {
        title: "We're still confirming your order",
        body: "Your payment went through but we couldn't load the order just now. Check your email for confirmation, or refresh this page in a minute.",
        icon: <AlertCircle className="w-8 h-8 text-[#B45309]" />,
      },
    };
    const c = copy[view];
    return (
      <main className="min-h-screen bg-[#FEF6E8] pt-24 pb-16 flex items-center">
        <div className="container max-w-xl">
          <div className="bg-white rounded-2xl border border-[#D4A017]/20 shadow-sm p-8 text-center">
            <div className="flex justify-center mb-4">{c.icon}</div>
            <h1 className="font-display font-bold text-[#1A0A00] text-2xl mb-2">{c.title}</h1>
            <p className="text-sm text-[#1A0A00]/60 mb-6">{c.body}</p>
            <div className="flex flex-col sm:flex-row gap-3 justify-center">
              {view === "failed" && <Link href="/checkout" className="btn-crimson justify-center">Back to checkout</Link>}
              {(view === "processing" || view === "error") && (
                <Link href={`/track/${orderId}`} className="btn-crimson justify-center">Track order</Link>
              )}
              <Link href="/menu" className="btn-gold-outline justify-center">Back to menu</Link>
            </div>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-[#FEF6E8] pt-24 pb-16 flex items-center">
      <div className="container max-w-2xl">
        <motion.div
          className="bg-white rounded-2xl border border-[#D4A017]/20 shadow-lg overflow-hidden"
          initial={{ opacity: 0, y: 24 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.5 }}
        >
          <div className="bg-[#7B2D2D] px-8 py-10 text-center">
            <motion.div
              initial={{ scale: 0.5, opacity: 0 }} animate={{ scale: 1, opacity: 1 }}
              transition={{ duration: 0.4, delay: 0.2 }}
              className="w-16 h-16 bg-[#D4A017] rounded-full flex items-center justify-center mx-auto mb-4"
            >
              <CheckCircle2 className="w-8 h-8 text-[#1A0A00]" />
            </motion.div>
            <h1 className="font-display font-bold text-white text-3xl mb-2">Order confirmed!</h1>
            <p className="text-white/70">Thank you for your order</p>
            <div className="mt-4 inline-block bg-white/10 rounded-lg px-4 py-2">
              <span className="text-[#D4A017] font-mono font-bold text-lg">{shortId}</span>
            </div>
            {order && <p className="text-white/70 text-sm mt-3">Total paid · ${Number(order.total).toFixed(2)}</p>}
          </div>

          <div className="p-8 space-y-6">
            <div className="flex items-start gap-3 bg-[#FEF6E8] rounded-xl p-4">
              <MapPin className="w-5 h-5 text-[#7B2D2D] mt-0.5 shrink-0" />
              <div>
                <p className="font-semibold text-[#1A0A00]">Pickup details</p>
                <p className="text-sm text-[#1A0A00]/60 mt-1">
                  Ready in <strong>25–35 minutes</strong>. The exact pickup address is in your confirmation email.
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3 bg-[#FEF6E8] rounded-xl p-4">
              <Mail className="w-5 h-5 text-[#7B2D2D] mt-0.5 shrink-0" />
              <div>
                <p className="font-semibold text-[#1A0A00]">Confirmation email</p>
                <p className="text-sm text-[#1A0A00]/60 mt-1">
                  Your receipt and pickup address are on their way
                  {order?.customer_email ? ` to ${order.customer_email}` : " to your email"}.
                </p>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row gap-3 pt-2">
              <Link href={`/track/${orderId}`} className="btn-crimson flex-1 justify-center">
                Track order <ArrowRight className="w-4 h-4" />
              </Link>
              <Link href="/menu" className="btn-gold-outline flex-1 justify-center">Order again</Link>
            </div>
          </div>
        </motion.div>
      </div>
    </main>
  );
}

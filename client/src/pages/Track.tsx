// =============================================================
// VISHVA FOODS — Order Tracking (PICKUP ONLY)
// Polls /api/orders/:id for status. Timeline:
//   Received → Being prepared → Ready for pickup → Picked up
// Handles: unknown order ids, unpaid (abandoned) orders, cancelled
// or refunded orders, and stops polling once an order is final.
// =============================================================
import { useEffect, useState } from "react";
import { Link, useParams, useLocation } from "wouter";
import { motion } from "framer-motion";
import { CheckCircle2, Circle, Clock, Phone, ArrowLeft, Package, ShoppingBag, BellRing, AlertCircle, XCircle } from "lucide-react";

type PickupStatus = "received" | "preparing" | "ready" | "delivered";

const STEPS: { key: PickupStatus; label: string; icon: React.ReactNode; description: string }[] = [
  { key: "received", label: "Order received", icon: <CheckCircle2 className="w-5 h-5" />, description: "We've got your order and are getting started." },
  { key: "preparing", label: "Being prepared", icon: <Package className="w-5 h-5" />, description: "Your food is being freshly cooked in our kitchen." },
  { key: "ready", label: "Ready for pickup", icon: <BellRing className="w-5 h-5" />, description: "Come on by — your order is packed and waiting." },
  { key: "delivered", label: "Picked up", icon: <ShoppingBag className="w-5 h-5" />, description: "Enjoy your meal! 🎉" },
];
const ORDER: PickupStatus[] = ["received", "preparing", "ready", "delivered"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface PublicOrder {
  id: string;
  status: string;
  paid: boolean;
}

type LoadState = "loading" | "ok" | "notfound" | "error";

function normalizeStatus(s: string): PickupStatus {
  if (s === "out_for_delivery") return "ready"; // legacy value
  return (ORDER as string[]).includes(s) ? (s as PickupStatus) : "received";
}

export default function TrackPage() {
  const params = useParams<{ orderId: string }>();
  const orderId = (params.orderId ?? "").trim();
  const validId = UUID_RE.test(orderId);
  const [, navigate] = useLocation();

  const [order, setOrder] = useState<PublicOrder | null>(null);
  const [state, setState] = useState<LoadState>(validId ? "loading" : "notfound");
  const [lookup, setLookup] = useState("");
  const [lookupError, setLookupError] = useState("");

  useEffect(() => {
    if (!orderId) return;
    if (!validId) {
      setState("notfound");
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function load() {
      try {
        const res = await fetch(`/api/orders/${orderId}`);
        if (cancelled) return;
        if (res.status === 404) return setState("notfound"); // stop polling
        if (!res.ok) throw new Error();
        const data: PublicOrder = await res.json();
        if (cancelled) return;
        setOrder(data);
        setState("ok");
        const final = data.status === "delivered" || data.status === "cancelled";
        if (!final) timer = setTimeout(load, 10000);
      } catch {
        if (cancelled) return;
        setState((s) => (s === "ok" ? s : "error"));
        timer = setTimeout(load, 15000); // keep trying through brief outages
      }
    }
    load();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [orderId, validId]);

  const submitLookup = () => {
    const raw = lookup.trim();
    if (UUID_RE.test(raw)) {
      setLookupError("");
      navigate(`/track/${raw}`);
    } else {
      setLookupError("Please use the full tracking link or order ID from your confirmation email (the short VF- code alone isn't enough).");
    }
  };

  const status = normalizeStatus(order?.status ?? "received");
  const currentIndex = ORDER.indexOf(status);
  const shortId = `VF-${orderId.slice(0, 8).toUpperCase()}`;

  const notice = (icon: React.ReactNode, title: string, body: string) => (
    <div className="bg-white rounded-2xl border border-[#D4A017]/20 shadow-sm p-8 text-center">
      <div className="flex justify-center mb-3">{icon}</div>
      <h1 className="font-display font-bold text-[#1A0A00] text-xl mb-2">{title}</h1>
      <p className="text-sm text-[#1A0A00]/60">{body}</p>
      <a href="tel:+17035550000" className="mt-5 inline-flex items-center gap-2 btn-gold-outline text-sm">
        <Phone className="w-4 h-4" /> Call us
      </a>
    </div>
  );

  let content: React.ReactNode = null;
  if (orderId) {
    if (state === "loading") {
      content = <p className="text-center text-[#1A0A00]/50 py-12">Loading your order…</p>;
    } else if (state === "notfound") {
      content = notice(
        <AlertCircle className="w-8 h-8 text-[#B45309]" />,
        "We couldn't find that order",
        "Double-check the link from your confirmation email. If you were charged and can't find your order, give us a call."
      );
    } else if (state === "error" && !order) {
      content = notice(
        <AlertCircle className="w-8 h-8 text-[#B45309]" />,
        "Couldn't load your order",
        "We're having trouble reaching our system. This page will keep retrying."
      );
    } else if (order && !order.paid) {
      content = notice(
        <Clock className="w-8 h-8 text-[#B45309]" />,
        "Awaiting payment",
        "We haven't received payment for this order, so it hasn't been sent to the kitchen. If you completed checkout, give it a minute and refresh."
      );
    } else if (order && order.status === "cancelled") {
      content = notice(
        <XCircle className="w-8 h-8 text-[#B45309]" />,
        "This order was cancelled",
        "If you were charged, your refund goes back to your original payment method. Questions? Give us a call."
      );
    } else if (order) {
      content = (
        <div className="bg-white rounded-2xl border border-[#D4A017]/20 shadow-sm overflow-hidden">
          <div className="bg-[#7B2D2D] px-6 py-6">
            <p className="text-white/60 text-sm mb-1">Tracking order</p>
            <h1 className="font-display font-bold text-white text-2xl font-mono">{shortId}</h1>
            <div className="mt-2 flex items-center gap-1.5">
              <Clock className="w-4 h-4 text-[#D4A017]" />
              <span className="text-[#D4A017] text-sm font-medium">
                {status === "delivered" ? "Picked up — enjoy!" : status === "ready" ? "Ready for pickup now" : "Ready in 25–35 min"}
              </span>
            </div>
          </div>

          <div className="p-6">
            <div className="relative">
              <div className="absolute left-5 top-5 bottom-5 w-0.5 bg-[#D4A017]/20" />
              <div className="space-y-6">
                {STEPS.map((step, i) => {
                  const stepIndex = ORDER.indexOf(step.key);
                  const isCompleted = stepIndex <= currentIndex;
                  const isCurrent = step.key === status;
                  return (
                    <motion.div
                      key={step.key} className="relative flex items-start gap-4"
                      initial={{ opacity: 0, x: -16 }} animate={{ opacity: 1, x: 0 }}
                      transition={{ duration: 0.4, delay: i * 0.1 }}
                    >
                      <div className={`relative z-10 w-10 h-10 rounded-full flex items-center justify-center shrink-0 transition-all ${
                        isCompleted ? "bg-[#7B2D2D] text-white" : "bg-[#FEF6E8] text-[#1A0A00]/30 border-2 border-[#D4A017]/20"
                      } ${isCurrent ? "ring-4 ring-[#7B2D2D]/20" : ""}`}>
                        {isCompleted ? step.icon : <Circle className="w-5 h-5" />}
                      </div>
                      <div className={`pt-1.5 ${isCompleted ? "" : "opacity-40"}`}>
                        <p className={`font-semibold text-sm ${isCurrent ? "text-[#7B2D2D]" : "text-[#1A0A00]"}`}>
                          {step.label}
                          {isCurrent && <span className="ml-2 text-xs bg-[#7B2D2D] text-white px-2 py-0.5 rounded-full">Current</span>}
                        </p>
                        <p className="text-xs text-[#1A0A00]/50 mt-0.5">{step.description}</p>
                      </div>
                    </motion.div>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="px-6 pb-6">
            <div className="border-t border-[#D4A017]/15 pt-5">
              <p className="text-sm text-[#1A0A00]/50 mb-3">Need help with your order?</p>
              <a href="tel:+17035550000" className="inline-flex items-center gap-2 btn-gold-outline text-sm" aria-label="Call Vishva Foods">
                <Phone className="w-4 h-4" /> Call us
              </a>
            </div>
          </div>
        </div>
      );
    }
  }

  return (
    <main className="min-h-screen bg-[#FEF6E8] pt-24 pb-16">
      <div className="container max-w-2xl py-8">
        <Link href="/" className="inline-flex items-center gap-1.5 text-sm text-[#7B2D2D] hover:text-[#6A2626] mb-6 font-medium">
          <ArrowLeft className="w-4 h-4" /> Back to Home
        </Link>

        {content}

        {!orderId && (
          <div className="mt-6 bg-white rounded-xl border border-[#D4A017]/15 p-6">
            <h2 className="font-display font-semibold text-[#1A0A00] mb-3">Track an order</h2>
            <div className="flex gap-3">
              <input
                type="text" value={lookup}
                onChange={(e) => { setLookup(e.target.value); setLookupError(""); }}
                onKeyDown={(e) => { if (e.key === "Enter") submitLookup(); }}
                placeholder="Paste your order ID"
                className="flex-1 border border-[#1A0A00]/20 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-[#7B2D2D]/30 focus:border-[#7B2D2D]"
              />
              <button onClick={submitLookup} className="btn-crimson text-sm px-4 py-2.5">Track</button>
            </div>
            <p className={`text-xs mt-2 ${lookupError ? "text-[#B45309]" : "text-[#1A0A00]/40"}`}>
              {lookupError || "Your order ID and a tracking link are in your confirmation email."}
            </p>
          </div>
        )}
      </div>
    </main>
  );
}

-- =============================================================
-- VISHVA FOODS — Migration 004: harden orders
-- Pickup-only + money integrity, enforced by the database itself
-- (defense in depth behind the server's checks).
-- Safe on top of 002/003. Two checks are NOT VALID only because one
-- legacy $0 test row predates them; they still apply to every NEW or
-- UPDATED row.
-- =============================================================

-- 1) No direct client writes. Orders are created only by the server
--    (service role, which bypasses RLS). This policy let any
--    Supabase-authenticated user insert orders — even ones marked
--    paid — using the public anon key, skipping the server entirely.
DROP POLICY IF EXISTS "orders_customer_insert" ON public.orders;

-- 2) Pickup-only. To re-enable delivery later, drop this constraint
--    and restore the delivery UI/API in the same change.
ALTER TABLE public.orders ADD CONSTRAINT orders_pickup_only
  CHECK (fulfillment_type = 'pickup' AND coalesce(delivery_fee, 0) = 0 AND delivery_address IS NULL);

-- 3) Money integrity.
ALTER TABLE public.orders ADD CONSTRAINT orders_amounts_nonnegative
  CHECK (subtotal >= 0 AND tax >= 0 AND coalesce(delivery_fee, 0) >= 0);
ALTER TABLE public.orders ADD CONSTRAINT orders_total_matches
  CHECK (total = subtotal + tax + coalesce(delivery_fee, 0));
ALTER TABLE public.orders ADD CONSTRAINT orders_total_min_charge
  CHECK (total >= 0.50) NOT VALID;
ALTER TABLE public.orders ADD CONSTRAINT orders_items_nonempty
  CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) BETWEEN 1 AND 50) NOT VALID;

-- 4) One Stripe PaymentIntent can pay for at most one order.
CREATE UNIQUE INDEX IF NOT EXISTS orders_stripe_payment_intent_unique
  ON public.orders (stripe_payment_intent_id)
  WHERE stripe_payment_intent_id IS NOT NULL;

-- 5) Pickup status flow: received → preparing → ready → delivered ("picked up"),
--    or cancelled. ("out_for_delivery" no longer applies.)
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_status_check
  CHECK (status IN ('received', 'preparing', 'ready', 'delivered', 'cancelled'));

-- 6) Flags the server relies on are never NULL.
--    (pickup_address_sent = "confirmation email sent"; the server claims it
--     atomically so the email goes out exactly once.)
ALTER TABLE public.orders ALTER COLUMN paid SET DEFAULT false;
ALTER TABLE public.orders ALTER COLUMN paid SET NOT NULL;
ALTER TABLE public.orders ALTER COLUMN status SET DEFAULT 'received';
ALTER TABLE public.orders ALTER COLUMN status SET NOT NULL;
ALTER TABLE public.orders ALTER COLUMN pickup_address_sent SET DEFAULT false;
ALTER TABLE public.orders ALTER COLUMN pickup_address_sent SET NOT NULL;

-- 7) Kitchen queue lookup (paid orders, newest first) and refund lookup.
CREATE INDEX IF NOT EXISTS idx_orders_paid_created ON public.orders (paid, created_at DESC);

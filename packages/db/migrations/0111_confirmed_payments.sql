-- M2.7: what comes of a payment beside the order itself: the emails about it, and a second payment for the
-- same game (plan 6.4, 6.5, design 10.2).

-- An email about an order, its receipt first. It goes to a buyer, so like a viewer's it is never filed
-- under a streamer (AT-39). What it says is read from the order when it goes.
ALTER TABLE messages
  ADD COLUMN order_id uuid REFERENCES orders (id),
  ADD CONSTRAINT messages_order CHECK (
    order_id IS NULL
    OR (kind = 'service' AND creator_id IS NULL AND lead_id IS NULL AND notify_signup_id IS NULL)
  );
--> statement-breakpoint
-- Every other service message has a streamer or a sign-up; one about an order has the order instead.
ALTER TABLE messages DROP CONSTRAINT messages_check2;
--> statement-breakpoint
ALTER TABLE messages ADD CONSTRAINT messages_check2 CHECK (
  kind IN ('sequence', 'launch', 'reply') OR creator_id IS NOT NULL
  OR (kind = 'service' AND (notify_signup_id IS NOT NULL OR order_id IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX messages_order_id ON messages (order_id) WHERE order_id IS NOT NULL;
--> statement-breakpoint
-- What somebody bought is told to them and to nobody else, whatever the application asks for.
CREATE FUNCTION messages_order_recipient() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM orders o JOIN users u ON u.id = o.buyer_user_id
    WHERE o.id = NEW.order_id AND u.email = NEW.recipient AND u.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'an email about an order goes to its buyer''s own address'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER messages_order_recipient BEFORE INSERT OR UPDATE OF order_id, recipient ON messages
  FOR EACH ROW WHEN (NEW.order_id IS NOT NULL)
  EXECUTE FUNCTION messages_order_recipient();
--> statement-breakpoint
-- What it is about is part of a sent message's record, as its lead, its streamer and its sign-up are
-- (0025, 0037).
CREATE OR REPLACE FUNCTION messages_sent_fixed() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF (OLD.sent_at IS NOT NULL OR OLD.cancelled_at IS NOT NULL) AND (
    NEW.sent_at IS DISTINCT FROM OLD.sent_at OR NEW.recipient <> OLD.recipient OR NEW.kind <> OLD.kind
    OR NEW.creator_id IS DISTINCT FROM OLD.creator_id OR NEW.lead_id IS DISTINCT FROM OLD.lead_id
    OR NEW.notify_signup_id IS DISTINCT FROM OLD.notify_signup_id
    OR NEW.order_id IS DISTINCT FROM OLD.order_id
    OR NEW.sequence_step IS DISTINCT FROM OLD.sequence_step OR NEW.template_id <> OLD.template_id
    OR NEW.variant_id IS DISTINCT FROM OLD.variant_id OR NEW.idempotency_key <> OLD.idempotency_key
    OR NEW.created_at <> OLD.created_at OR NEW.gate_until IS DISTINCT FROM OLD.gate_until
    OR NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at
    OR NEW.cancel_reason IS DISTINCT FROM OLD.cancel_reason
    OR (OLD.provider_id IS NOT NULL AND NEW.provider_id IS DISTINCT FROM OLD.provider_id)
  ) THEN
    RAISE EXCEPTION 'a sent or cancelled message is a record and does not change' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

-- A buyer who paid for a game twice, with two orders: the one whose payment came second names the one that
-- stands. It never becomes a paid order, so it gives no licence and nobody earns on it, and its money goes
-- back. What Stripe charged stays on it, which is what its refund is known by.
ALTER TABLE orders
  ADD COLUMN duplicate_of uuid REFERENCES orders (id),
  ADD CONSTRAINT orders_duplicate CHECK (
    duplicate_of IS NULL
    OR (duplicate_of <> id AND status IN ('expired', 'failed') AND paid_at IS NULL AND n_cents IS NULL
        AND total_cents IS NOT NULL AND stripe_payment_intent_id IS NOT NULL)
  );
--> statement-breakpoint
GRANT UPDATE (duplicate_of) ON orders TO sp_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION orders_amounts_written_once() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF (OLD.tax_cents IS NOT NULL AND NEW.tax_cents IS DISTINCT FROM OLD.tax_cents)
    OR (OLD.total_cents IS NOT NULL AND NEW.total_cents IS DISTINCT FROM OLD.total_cents)
    OR (OLD.fee_cents IS NOT NULL AND NEW.fee_cents IS DISTINCT FROM OLD.fee_cents)
    OR (OLD.n_cents IS NOT NULL AND NEW.n_cents IS DISTINCT FROM OLD.n_cents)
    OR (OLD.paid_at IS NOT NULL AND NEW.paid_at IS DISTINCT FROM OLD.paid_at) THEN
    RAISE EXCEPTION 'an order''s charged amounts and N are written once' USING ERRCODE = 'restrict_violation';
  END IF;
  -- Those are the amounts of one payment, and its refunds and disputes are known by its IDs.
  IF OLD.total_cents IS NOT NULL
    AND ((OLD.stripe_payment_intent_id IS NOT NULL
          AND NEW.stripe_payment_intent_id IS DISTINCT FROM OLD.stripe_payment_intent_id)
      OR (OLD.stripe_charge_id IS NOT NULL
          AND NEW.stripe_charge_id IS DISTINCT FROM OLD.stripe_charge_id)) THEN
    RAISE EXCEPTION 'an order keeps the payment that its amounts are of' USING ERRCODE = 'restrict_violation';
  END IF;
  -- Or a payment on its way back to the buyer could turn into a sale.
  IF OLD.duplicate_of IS NOT NULL AND NEW.duplicate_of IS DISTINCT FROM OLD.duplicate_of THEN
    RAISE EXCEPTION 'a second payment stays one' USING ERRCODE = 'restrict_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- Stripe's events that nobody has handled yet: the watchdog counts them every minute (plan 3.8).
CREATE INDEX stripe_events_unprocessed ON stripe_events (received_at) WHERE processed_at IS NULL;

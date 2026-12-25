-- M2.12: payments that went back to their buyer (plan 5.5, 6.4): what is left of the sale then, and what
-- the company pays for it.

-- Money for a game that its buyer had already paid for: on another page of the same order, or with
-- another order, which says so in `duplicate_of`. It is no sale and it goes back. What Stripe keeps of it
-- for the card is the company's cost, and its refunds name it in `second_payment_id`, so nobody takes them
-- for refunds of the sale.
CREATE TABLE second_payments (
  payment_intent_id text PRIMARY KEY CHECK (payment_intent_id ~ '^pi_'),
  order_id uuid NOT NULL REFERENCES orders (id),
  charge_id text NOT NULL UNIQUE,
  total_cents bigint NOT NULL CHECK (total_cents > 0),
  tax_cents bigint NOT NULL CHECK (tax_cents >= 0),
  -- What Stripe took for the card, once it has said so; written with the cost in the ledger.
  fee_cents bigint CHECK (fee_cents >= 0),
  paid_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX second_payments_order_id ON second_payments (order_id);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON second_payments FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (fee_cents) ON second_payments TO sp_app;
--> statement-breakpoint
ALTER TABLE refunds ADD CONSTRAINT refunds_second_payment
  FOREIGN KEY (second_payment_id) REFERENCES second_payments (payment_intent_id);
--> statement-breakpoint

-- Since when the ledger lacks something that we know of an order's money. Whoever brings the news sets it
-- in the same transaction, and whoever settles the order takes it away with the posting. So when somebody
-- dies between the two, the sweep finds the order, whatever the news was.
ALTER TABLE orders ADD COLUMN unsettled_since timestamptz;
--> statement-breakpoint
GRANT UPDATE (unsettled_since) ON orders TO sp_app;
--> statement-breakpoint
UPDATE orders SET unsettled_since = paid_at WHERE paid_at IS NOT NULL AND n_cents IS NULL;
--> statement-breakpoint
DROP INDEX orders_unsettled;
--> statement-breakpoint
CREATE INDEX orders_unsettled ON orders (unsettled_since) WHERE unsettled_since IS NOT NULL;

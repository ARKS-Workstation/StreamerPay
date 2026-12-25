-- Every movement on our balance at Stripe, once (plan 5.7; docs/db.md "Reconciliation"), to find what
-- one side has and the other has not. Only Stripe's numbers and the amounts: what Stripe writes about a
-- movement can quote a customer, and is left out.
CREATE TABLE stripe_balance_transactions (
  id text PRIMARY KEY CHECK (id <> ''),
  -- Stripe's words for it, and what we take it to be about (`balanceSubject` in @sp/domain).
  type text NOT NULL CHECK (type <> ''),
  reporting_category text NOT NULL,
  subject text NOT NULL CHECK (subject IN ('payment', 'refund', 'dispute', 'account', 'unknown')),
  -- The charge, refund, dispute or payout that it belongs to.
  source_id text,
  -- In the smallest unit of the currency that the account settles in; negative for money that leaves.
  currency text NOT NULL CHECK (currency ~ '^[a-z]{3}$'),
  exchange_rate numeric CHECK (exchange_rate > 0),
  amount bigint NOT NULL,
  fee bigint NOT NULL,
  net bigint NOT NULL,
  -- The amount in US cents, where Stripe says enough to work it out, and of a payment what Stripe
  -- took for the card (`cardFeeCents`).
  cents bigint,
  card_fee_cents bigint,
  -- When it happened at Stripe.
  created_at timestamptz NOT NULL,
  stored_at timestamptz NOT NULL DEFAULT now(),
  CHECK (card_fee_cents IS NULL OR subject = 'payment')
);
--> statement-breakpoint
CREATE INDEX stripe_balance_transactions_source ON stripe_balance_transactions (source_id)
  WHERE source_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX stripe_balance_transactions_created ON stripe_balance_transactions (created_at);
--> statement-breakpoint
-- A movement never changes once Stripe has listed it.
REVOKE UPDATE, DELETE ON stripe_balance_transactions FROM sp_app;
--> statement-breakpoint

-- How far Stripe's balance was read, in the one row there is: every movement from before `read_to` is
-- stored. Stripe lists the newest first, so that is so only once a reading came to its end.
CREATE TABLE stripe_balance_reads (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  read_to timestamptz NOT NULL,
  finished_at timestamptz NOT NULL
);
--> statement-breakpoint
REVOKE DELETE ON stripe_balance_reads FROM sp_app;

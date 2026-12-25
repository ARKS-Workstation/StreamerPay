-- M2.15: what we answer a bank (plan 6.7, P36 part 2; Refund Policy 14.4).

ALTER TABLE disputes
  -- What Stripe took for our answer, as part of `fee_cents`: a fee that came without money moving.
  ADD COLUMN counter_fee_cents bigint NOT NULL DEFAULT 0 CHECK (counter_fee_cents >= 0);
--> statement-breakpoint

-- One answer for each time that a bank waits for one: while it only asks, and once it takes the money.
-- It is written down before it goes to Stripe, so that sending it again sends the very same.
CREATE TABLE dispute_answers (
  dispute_id uuid NOT NULL REFERENCES disputes (id),
  stage text NOT NULL CHECK (stage IN ('inquiry', 'dispute')),
  answer text NOT NULL CHECK (answer IN ('evidence', 'accept')),
  why text NOT NULL CHECK (why IN ('refunded', 'owed', 'used', 'unused', 'asked')),
  -- The proof we sent (`DisputeEvidence`), without anything that names the buyer.
  evidence jsonb,
  decided_at timestamptz NOT NULL,
  -- When Stripe had it.
  sent_at timestamptz,
  -- Stripe's word for why it did not take it. A founder answers at Stripe then.
  refusal text CHECK (refusal <> ''),
  PRIMARY KEY (dispute_id, stage),
  CHECK ((answer = 'evidence') = (evidence IS NOT NULL)),
  -- A bank that only asks has nothing that we could let the buyer keep.
  CHECK (answer = 'evidence' OR stage = 'dispute')
);
--> statement-breakpoint
REVOKE ALL ON dispute_answers FROM sp_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON dispute_answers TO sp_app;
--> statement-breakpoint
GRANT UPDATE (sent_at, refusal) ON dispute_answers TO sp_app;

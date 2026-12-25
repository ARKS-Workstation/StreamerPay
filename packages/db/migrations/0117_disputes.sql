-- M2.14: disputes (plan 5.5, 6.7, P4; Refund Policy 14). What the bank has of a payment and what
-- Stripe took for it are kept as Stripe's balance transactions say, never from a constant.
ALTER TABLE disputes
  -- The payment it is about, when that is not the one that the order's sale is of (0115).
  ADD COLUMN second_payment_id text REFERENCES second_payments (payment_intent_id),
  -- What of the payment the bank has at this moment: nothing until it takes it, and nothing again once
  -- it has given it back.
  ADD COLUMN taken_cents bigint NOT NULL DEFAULT 0,
  -- What Stripe gave back of `fee_cents`, which is all that it took for the dispute.
  ADD COLUMN fee_returned_cents bigint NOT NULL DEFAULT 0 CHECK (fee_returned_cents >= 0),
  -- Why, in Stripe's word (`fraudulent`, `product_not_received`), and until when it takes an answer.
  ADD COLUMN reason text CHECK (reason <> ''),
  ADD COLUMN answer_by timestamptz,
  ADD CONSTRAINT disputes_taken CHECK (taken_cents BETWEEN 0 AND amount_cents);

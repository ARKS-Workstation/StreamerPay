-- M2.22: what turns out later about a sale (plan 13; Creator Terms 8.3).

-- The name on a payment is in Stripe's message about it, for 90 days, and nowhere else. The daily check
-- compares it with the payout names of the streamer whose code was used, and finds it by the payment.
CREATE INDEX stripe_events_payment ON stripe_events ((payload #>> '{data,object,payment_intent}'))
  WHERE type = 'checkout.session.completed';

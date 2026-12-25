-- M2.35: the sales of some days, for the accountant's file (plan 5.7). Its postings are found by
-- `ledger_entry_groups_posted` (0220), and what Stripe moved by `stripe_balance_transactions_created` (0211).
CREATE INDEX orders_paid ON orders (paid_at) WHERE paid_at IS NOT NULL;

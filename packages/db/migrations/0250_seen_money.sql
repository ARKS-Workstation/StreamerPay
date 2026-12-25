-- What a streamer last saw of their money on the dashboard (design 6.2; Cookie Notice 4.2, decision
-- R5): a figure that has risen since then counts up. It stays with the account, whichever device they
-- look from next, and nothing of it is in their browser. Null while they have not seen the figure.
ALTER TABLE dashboard_settings
  ADD COLUMN seen_cleared_cents bigint CHECK (seen_cleared_cents >= 0),
  ADD COLUMN seen_pending_cents bigint CHECK (seen_pending_cents >= 0),
  ADD COLUMN seen_reserved_cents bigint CHECK (seen_reserved_cents >= 0),
  -- The payout bar, in whole percents of what a payout takes: cleared, and that with pending.
  ADD COLUMN seen_bar_cleared integer CHECK (seen_bar_cleared >= 0),
  ADD COLUMN seen_bar_total integer CHECK (seen_bar_total >= 0),
  ADD CONSTRAINT dashboard_settings_seen_bar CHECK (
    (seen_bar_cleared IS NULL) = (seen_bar_total IS NULL)
  );

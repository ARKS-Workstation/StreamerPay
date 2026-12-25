-- Payout details as a streamer gives them (plan 7.4, P10, T27; Creator Terms 16).
--
-- The end of the account number is sealed by itself: the dashboard shows it ("•••• 4821") without
-- opening the rest, which only the job that writes the bank's file does. Beside the hash of the account
-- there is one of everything that was typed, by which we know details that we have already, and one of
-- the account's country and end alone, which finds one account that was given in two ways. All three are
-- made with the key of `hmac_key_version`. `message_id` is the email with the link that makes them count.
-- No foreign key: emails are deleted after a while, and these are sales records.
--
-- `verified_at` is when they began to count. First details wait for it here, since a founder checks the
-- name meanwhile; a change waits in `payout_detail_changes`, and is a version once it counts.
ALTER TABLE payout_profiles
  ADD COLUMN ending_encrypted bytea NOT NULL CHECK (octet_length(ending_encrypted) >= 29),
  ADD COLUMN details_hmac text NOT NULL CHECK (details_hmac ~ '^[0-9a-f]{64}$'),
  ADD COLUMN account_end_hmac text NOT NULL CHECK (account_end_hmac ~ '^[0-9a-f]{64}$'),
  ADD COLUMN message_id uuid UNIQUE;
--> statement-breakpoint
CREATE INDEX payout_profiles_account_end ON payout_profiles (account_end_hmac);
--> statement-breakpoint
CREATE INDEX payout_profiles_unconfirmed ON payout_profiles (creator_id) WHERE verified_at IS NULL;
--> statement-breakpoint

-- New details that wait for their streamer to open the link in our email (16.6 (b)), one per streamer.
-- They become the next version of the profile, or go after 24 hours; until then the old ones stand, so
-- a change that somebody else asked for changes nothing.
CREATE TABLE payout_detail_changes (
  creator_id uuid PRIMARY KEY REFERENCES creators (id),
  message_id uuid NOT NULL UNIQUE REFERENCES messages (id) ON DELETE CASCADE,
  -- The version that they become, which the sealed parts are bound to.
  version integer NOT NULL CHECK (version >= 2),
  bank_details_encrypted bytea NOT NULL CHECK (octet_length(bank_details_encrypted) >= 29),
  ending_encrypted bytea NOT NULL CHECK (octet_length(ending_encrypted) >= 29),
  key_version smallint NOT NULL CHECK (key_version >= 1),
  account_hmac text NOT NULL CHECK (account_hmac ~ '^[0-9a-f]{64}$'),
  details_hmac text NOT NULL CHECK (details_hmac ~ '^[0-9a-f]{64}$'),
  account_end_hmac text NOT NULL CHECK (account_end_hmac ~ '^[0-9a-f]{64}$'),
  hmac_key_version smallint NOT NULL CHECK (hmac_key_version >= 1),
  payout_name text NOT NULL CHECK (payout_name <> ''),
  country text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
REVOKE UPDATE ON payout_detail_changes FROM sp_app;
--> statement-breakpoint

-- A founder can hold payouts while it is not clear whether new bank details are the streamer's own.
-- Added to the reasons that there are, whichever those are by now.
DO $$
DECLARE
  reasons text;
BEGIN
  SELECT pg_get_expr(conbin, conrelid) INTO STRICT reasons FROM pg_constraint
  WHERE conname = 'hold_events_reason_check' AND conrelid = 'hold_events'::regclass;
  ALTER TABLE hold_events DROP CONSTRAINT hold_events_reason_check;
  EXECUTE format(
    'ALTER TABLE hold_events ADD CONSTRAINT hold_events_reason_check CHECK ((%s) OR reason = ''details_check'')',
    reasons
  );
END
$$;
--> statement-breakpoint

-- What waits for a founder about a payee: a name to check against the sanctions lists (16.5), new bank
-- details that came soon after something else changed on the account, and payouts that a founder holds
-- for either, until one of them ends that. Added to the kinds that there are, whichever those are by now.
DO $$
DECLARE
  kinds text;
BEGIN
  SELECT pg_get_expr(conbin, conrelid) INTO STRICT kinds FROM pg_constraint
  WHERE conname = 'founder_queue_items_kind_check' AND conrelid = 'founder_queue_items'::regclass;
  ALTER TABLE founder_queue_items DROP CONSTRAINT founder_queue_items_kind_check;
  EXECUTE format(
    'ALTER TABLE founder_queue_items ADD CONSTRAINT founder_queue_items_kind_check CHECK ((%s) OR kind IN (''payee_check'', ''payee_hold'', ''new_details''))',
    kinds
  );
END
$$;
--> statement-breakpoint

-- An account that two streamers gave in different ways is something they have in common as well
-- (account_end_hmac; 12.3). Other accounts can end like it, so it is a soft match, for a founder to look at.
ALTER TABLE referral_checks DROP CONSTRAINT referral_checks_matches;
--> statement-breakpoint
ALTER TABLE referral_checks ADD CONSTRAINT referral_checks_matches CHECK (
  array_position(matches, NULL) IS NULL
  AND matches <@ ARRAY['bank_account', 'card', 'bank_account_alike', 'payout_name', 'device', 'ip']
);

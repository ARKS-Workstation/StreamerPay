-- M2b.1, M2b.6, M2b.7, M2b.8: the monthly payout batch from its draft to what the bank made of it (plan
-- 7.2, 7.3, 7.5, P8, P9; Creator Terms 15 and 17).

-- A batch pays what had cleared at one moment, the one at which it was drafted.
ALTER TABLE payout_batches ADD COLUMN cutoff_at timestamptz NOT NULL DEFAULT now();
--> statement-breakpoint
-- Who pays it, and what they know it by (7.5). For our own bank that is a keyed hash of the file that a
-- founder brings there, after its key's version, which is all we keep of it, and the format it was written
-- in, so that the same file can be made again. A plain hash would give away the account number of a batch
-- with one transfer: everything else in its file is on the founders' page.
ALTER TABLE payout_batches
  DROP CONSTRAINT payout_batches_check3,
  DROP CONSTRAINT payout_batches_file_sha256_check,
  -- A batch from which every payout was taken out closes without going to the bank.
  DROP CONSTRAINT payout_batches_check2,
  ADD CONSTRAINT payout_batches_exported CHECK (
    CASE status WHEN 'closed' THEN true WHEN 'exported' THEN exported_at IS NOT NULL ELSE exported_at IS NULL END
  );
--> statement-breakpoint
ALTER TABLE payout_batches RENAME COLUMN file_sha256 TO provider_reference;
--> statement-breakpoint
ALTER TABLE payout_batches
  ADD COLUMN provider text,
  ADD COLUMN file_format text,
  -- Since when somebody waits for it to be handed over: the founder who approved it, or who asked for its
  -- bank file once more. A file is made only for them, so a job that runs twice makes no second one.
  ADD COLUMN export_asked_at timestamptz,
  -- Why the last try to hand it over failed, for the founder who waits for it.
  ADD COLUMN export_error text CHECK (export_error <> ''),
  -- Who took a bank file of it along last, and when. Another one could pay everybody in it twice.
  ADD COLUMN file_taken_at timestamptz,
  ADD COLUMN file_taken_by uuid REFERENCES users (id),
  ADD CONSTRAINT payout_batches_asked CHECK (export_asked_at IS NULL OR status IN ('approved', 'exported')),
  ADD CONSTRAINT payout_batches_file_taken CHECK (
    (file_taken_at IS NULL) = (file_taken_by IS NULL)
    AND (file_taken_at IS NULL OR provider = 'bank_file')
  ),
  ADD CONSTRAINT payout_batches_handed_over CHECK (
    (exported_at IS NULL) = (provider IS NULL) AND (provider IS NULL) = (provider_reference IS NULL)
    AND provider <> '' AND provider_reference <> ''
  ),
  ADD CONSTRAINT payout_batches_bank_file CHECK (
    CASE WHEN provider = 'bank_file'
      THEN provider_reference ~ '^[1-9][0-9]*:[0-9a-f]{64}$' AND coalesce(file_format, '') <> ''
      ELSE provider IS NULL OR file_format IS NULL
    END
  );
--> statement-breakpoint
CREATE OR REPLACE FUNCTION payout_batches_forward() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  rank_of jsonb := '{"draft": 0, "approved": 1, "exported": 2, "closed": 3}';
BEGIN
  IF (rank_of ->> NEW.status)::int < (rank_of ->> OLD.status)::int THEN
    RAISE EXCEPTION 'a payout batch only moves forward (% to %)', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status <> 'draft' AND (NEW.period <> OLD.period OR NEW.cutoff_at <> OLD.cutoff_at
      OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
      OR NEW.approved_at IS DISTINCT FROM OLD.approved_at) THEN
    RAISE EXCEPTION 'an approved batch keeps its period and approval' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.exported_at IS NOT NULL AND (NEW.exported_at IS DISTINCT FROM OLD.exported_at
      OR NEW.provider IS DISTINCT FROM OLD.provider
      OR NEW.file_format IS DISTINCT FROM OLD.file_format) THEN
    RAISE EXCEPTION 'an exported batch keeps its provider' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.file_taken_at IS NOT NULL AND (NEW.file_taken_at IS NULL OR NEW.file_taken_at < OLD.file_taken_at) THEN
    RAISE EXCEPTION 'a batch remembers when its bank file was taken' USING ERRCODE = 'check_violation';
  END IF;
  -- The same transfers make the same file, so its hash changes only when one was taken out of it again,
  -- and only while the bank has made none of them.
  IF OLD.exported_at IS NOT NULL AND NEW.provider_reference IS DISTINCT FROM OLD.provider_reference
     AND (NEW.file_format IS NULL OR NEW.status <> 'exported' OR payouts_at_the_bank(NEW.id)
       OR NOT EXISTS (SELECT 1 FROM payouts
                      WHERE batch_id = NEW.id AND failure = 'not_sent' AND exported_at IS NOT NULL)) THEN
    RAISE EXCEPTION 'an exported batch keeps its file hash' USING ERRCODE = 'check_violation';
  END IF;
  -- A founder approves (7.2 step 2).
  IF NEW.approved_by IS NOT NULL AND NEW.approved_by IS DISTINCT FROM OLD.approved_by
     AND NOT EXISTS (SELECT 1 FROM founders WHERE user_id = NEW.approved_by) THEN
    RAISE EXCEPTION 'only a founder approves a payout batch' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.status = 'exported' AND OLD.status <> 'exported'
     AND EXISTS (SELECT 1 FROM payouts WHERE batch_id = NEW.id AND status = 'included') THEN
    RAISE EXCEPTION 'every payout of a batch is exported with it' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'closed' AND OLD.status <> 'closed'
     AND EXISTS (SELECT 1 FROM payouts WHERE batch_id = NEW.id AND status IN ('included', 'exported')) THEN
    RAISE EXCEPTION 'a batch closes once every payout is paid or failed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

-- Until a founder approves it, a draft can still change: a sale in it is refunded, or a hold is placed.
-- What a payout would have paid then goes as a whole, with its items. Nothing else is ever deleted.
ALTER TABLE payout_items
  DROP CONSTRAINT payout_items_payout_id_fkey,
  ADD CONSTRAINT payout_items_payout_id_fkey FOREIGN KEY (payout_id) REFERENCES payouts (id) ON DELETE CASCADE;
--> statement-breakpoint
CREATE FUNCTION payouts_leave_a_draft() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  batch_status text;
BEGIN
  -- An approval running at the same time is waited for.
  SELECT status INTO batch_status FROM payout_batches WHERE id = OLD.batch_id FOR SHARE;
  IF batch_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'a payout is deleted only from a draft batch' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END
$$;
--> statement-breakpoint
CREATE TRIGGER payouts_leave_a_draft BEFORE DELETE ON payouts
  FOR EACH ROW EXECUTE FUNCTION payouts_leave_a_draft();
--> statement-breakpoint
GRANT DELETE ON payouts TO sp_app;
--> statement-breakpoint

-- A bank can take a transfer, and send it back days later. Such a payout failed as well: its lines are free
-- again, and it still says when it was paid and under which reference.
ALTER TABLE payouts
  DROP CONSTRAINT payouts_check,
  DROP CONSTRAINT payouts_check1,
  -- When it went to whoever pays the batch. One that was taken out before then has none, and is in no file.
  ADD COLUMN exported_at timestamptz,
  -- When its transfer last left our hands: in the bank file that a founder took along, or with the
  -- hand-over to a company that pays by itself.
  ADD COLUMN left_at timestamptz,
  ADD CONSTRAINT payouts_left CHECK (left_at IS NULL OR exported_at IS NOT NULL),
  -- Who stopped it: the bank, which refused the transfer or sent it back, so that the payee has to look at
  -- their details; or we, who did not send it.
  ADD COLUMN failure text CHECK (failure IN ('returned', 'not_sent')),
  ADD CONSTRAINT payouts_failure CHECK ((status = 'failed') = (failure IS NOT NULL)),
  -- The bank pays and returns only what went to it.
  ADD CONSTRAINT payouts_returned CHECK (failure <> 'returned' OR left_at IS NOT NULL),
  ADD CONSTRAINT payouts_exported CHECK (
    CASE status WHEN 'included' THEN exported_at IS NULL WHEN 'failed' THEN true ELSE exported_at IS NOT NULL END
  ),
  ADD CONSTRAINT payouts_paid CHECK (
    (paid_at IS NULL) = (bank_reference IS NULL) AND (paid_at IS NULL OR left_at IS NOT NULL)
    AND CASE status WHEN 'paid' THEN paid_at IS NOT NULL WHEN 'failed' THEN true ELSE paid_at IS NULL END
  );
--> statement-breakpoint
-- Whether the bank has a batch for sure: a transfer of it was paid, or came back. Its file is not made
-- again after that, because whoever is in it would be paid twice.
CREATE FUNCTION payouts_at_the_bank(p_batch uuid) RETURNS boolean
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM payouts
                 WHERE batch_id = p_batch AND (paid_at IS NOT NULL OR failure = 'returned'))
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION payouts_at_the_bank(uuid) TO sp_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION payouts_forward() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  batch_status text;
BEGIN
  IF NEW.batch_id <> OLD.batch_id OR NEW.creator_id <> OLD.creator_id
     OR NEW.payout_profile_id <> OLD.payout_profile_id OR NEW.amount_cents <> OLD.amount_cents THEN
    RAISE EXCEPTION 'a payout keeps its batch, payee, profile and amount' USING ERRCODE = 'check_violation';
  END IF;
  IF (OLD.exported_at IS NOT NULL AND NEW.exported_at IS DISTINCT FROM OLD.exported_at)
     OR (OLD.left_at IS NOT NULL AND (NEW.left_at IS NULL OR NEW.left_at < OLD.left_at))
     OR (OLD.paid_at IS NOT NULL AND (NEW.paid_at IS DISTINCT FROM OLD.paid_at
        OR NEW.bank_reference IS DISTINCT FROM OLD.bank_reference))
     OR (OLD.failed_at IS NOT NULL AND (NEW.failed_at IS DISTINCT FROM OLD.failed_at
        OR NEW.failure IS DISTINCT FROM OLD.failure OR NEW.failure_reason IS DISTINCT FROM OLD.failure_reason)) THEN
    RAISE EXCEPTION 'what became of a payout is written once' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF NOT (
    (OLD.status = 'included' AND NEW.status IN ('exported', 'failed'))
    OR (OLD.status = 'exported' AND NEW.status IN ('paid', 'failed'))
    OR (OLD.status = 'paid' AND NEW.status = 'failed')
  ) THEN
    RAISE EXCEPTION 'a payout goes included, exported, then paid or failed (not % to %)', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT status INTO batch_status FROM payout_batches WHERE id = NEW.batch_id FOR SHARE;
  IF NEW.status = 'exported' AND batch_status NOT IN ('approved', 'exported') THEN
    RAISE EXCEPTION 'a payout is exported only from an approved batch' USING ERRCODE = 'check_violation';
  END IF;
  -- One that is not in a draft any more, and must not go to the bank either.
  IF OLD.status = 'included' AND NEW.status = 'failed' AND batch_status <> 'approved' THEN
    RAISE EXCEPTION 'a payout is taken out of an approved batch before it is exported'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'exported' AND batch_status <> 'exported' THEN
    RAISE EXCEPTION 'a payout is marked paid or failed only in an exported batch' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- The first payout is the first that arrived and stayed. When the only one comes back, T25 applies again.
CREATE OR REPLACE FUNCTION payouts_first_paid() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE creators SET first_payout_at =
    (SELECT min(paid_at) FROM payouts WHERE creator_id = NEW.creator_id AND status = 'paid')
  WHERE id = NEW.creator_id;
  RETURN NULL;
END
$$;
--> statement-breakpoint
DROP TRIGGER payouts_first_paid ON payouts;
--> statement-breakpoint
CREATE TRIGGER payouts_first_paid AFTER UPDATE OF status ON payouts
  FOR EACH ROW WHEN (OLD.status <> NEW.status AND 'paid' IN (OLD.status, NEW.status))
  EXECUTE FUNCTION payouts_first_paid();
--> statement-breakpoint

-- The bank file, between the job that writes it and the founder who takes it to the bank. It is sealed, goes
-- once it was downloaded, and is gone after an hour either way: we keep its hash and nothing else.
CREATE TABLE payout_files (
  batch_id uuid PRIMARY KEY REFERENCES payout_batches (id),
  -- The format it is written in, and its keyed hash, which the batch keeps once it was handed over with it.
  format text NOT NULL CHECK (format <> ''),
  reference text NOT NULL CHECK (reference ~ '^[1-9][0-9]*:[0-9a-f]{64}$'),
  -- How many transfers are in it. It is given out only while just as many are still to be made: transfers
  -- leave a batch and never join it, so those are the same ones.
  transfers integer NOT NULL CHECK (transfers > 0),
  -- AES-256-GCM: a 12-byte nonce and a 16-byte tag around at least one byte.
  file_encrypted bytea NOT NULL CHECK (octet_length(file_encrypted) >= 29),
  key_version smallint NOT NULL CHECK (key_version >= 1),
  made_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  CHECK (expires_at > made_at AND expires_at <= made_at + interval '1 hour')
);
--> statement-breakpoint

-- What the bank charges us for a transfer that came back (P9). It is ours, belongs to no order, and is
-- taken back only by a line of its own kind.
ALTER TABLE ledger_entries DROP CONSTRAINT ledger_entries_line_check;
--> statement-breakpoint
ALTER TABLE ledger_entries
  ADD CONSTRAINT ledger_entries_line_check CHECK (line IN (
    'commission', 'referral', 'platform_share', 'publisher_share', 'boost',
    'reversal', 'referral_reversal', 'referrer_absorbed',
    'unreturned_fee', 'dispute_fee', 'dispute_fee_returned', 'void_transfer', 'bank_return_fee'
  )),
  ADD CONSTRAINT ledger_entries_bank_return_fee CHECK (
    line <> 'bank_return_fee'
    OR (account_type = 'company_cost' AND order_id IS NULL
        AND (amount_cents < 0) = (reverses_entry_id IS NULL))
  );
--> statement-breakpoint
CREATE OR REPLACE FUNCTION ledger_is_fee(p_line text) RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$ SELECT p_line IN ('unreturned_fee', 'dispute_fee', 'dispute_fee_returned', 'bank_return_fee') $$;
--> statement-breakpoint

-- A founder confirms with their passkey before money moves (3.8, design Appendix B 7). Such a challenge is
-- one founder's and good for one action, which it names, so an answer to it can do nothing else.
ALTER TABLE webauthn_challenges
  DROP CONSTRAINT webauthn_challenges_purpose_check,
  DROP CONSTRAINT webauthn_challenges_check1,
  ADD COLUMN action text CHECK (action <> ''),
  ADD CONSTRAINT webauthn_challenges_purpose_check
    CHECK (purpose IN ('registration', 'authentication', 'confirmation')),
  ADD CONSTRAINT webauthn_challenges_check1 CHECK ((purpose = 'authentication') = (user_id IS NULL)),
  ADD CONSTRAINT webauthn_challenges_action CHECK ((purpose = 'confirmation') = (action IS NOT NULL));
--> statement-breakpoint

-- "Paid $X" (7.2 step 5) is about one payout of its reader.
ALTER TABLE payouts ADD CONSTRAINT payouts_of_creator UNIQUE (id, creator_id);
--> statement-breakpoint
ALTER TABLE messages
  ADD COLUMN payout_id uuid,
  ADD CONSTRAINT messages_payout FOREIGN KEY (payout_id, creator_id) REFERENCES payouts (id, creator_id),
  ADD CONSTRAINT messages_payout_kind CHECK (payout_id IS NULL OR (kind = 'service' AND creator_id IS NOT NULL));
--> statement-breakpoint
CREATE INDEX messages_payout ON messages (payout_id) WHERE payout_id IS NOT NULL;
--> statement-breakpoint
-- Two rules that others add to as well, so each is taken as it stands and added to:
-- 'overtaken' is an email that did not go because what it would have said was no longer so when its
-- turn came, as when the bank sent the money back first; and a payout that did not arrive is told by
-- email and on the dashboard, as a notice of its own kind (Creator Terms 17.1).
DO $$
DECLARE
  rule text;
  added record;
BEGIN
  FOR added IN
    SELECT * FROM (VALUES
      ('messages', 'messages_cancel_reason_check', 'cancel_reason', 'overtaken'),
      ('account_notices', 'account_notices_kind_check', 'kind', 'payout')
    ) AS v (of_table, of_rule, of_column, new_value)
  LOOP
    SELECT pg_get_expr(conbin, conrelid) INTO STRICT rule FROM pg_constraint
    WHERE conname = added.of_rule AND conrelid = added.of_table::regclass;
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', added.of_table, added.of_rule);
    EXECUTE format(
      'ALTER TABLE %I ADD CONSTRAINT %I CHECK ((%s) OR %I = %L)',
      added.of_table, added.of_rule, rule, added.of_column, added.new_value
    );
  END LOOP;
END
$$;
--> statement-breakpoint

-- The first payout that arrived is a milestone (11.7), reached once.
CREATE UNIQUE INDEX funnel_events_first_payout ON funnel_events (subject_id)
  WHERE event = 'creator.first_payout_paid';

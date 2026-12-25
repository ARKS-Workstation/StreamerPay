-- M2.34: the checks of the money (plan 5.7, 3.8; docs/db.md "Checks of the money"): how far they came,
-- what they are quick by, and items in the founder queue that end by themselves.

-- The last run of each kind that came to its end, whatever it found.
CREATE TABLE ledger_check_runs (
  -- `changed`: what had changed since the run before it; `all`: everything there is.
  run text PRIMARY KEY CHECK (run IN ('changed', 'all')),
  -- By this database's clock, which also stamps what changes: the next run looks at all that came later.
  began_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL CHECK (finished_at >= began_at),
  orders integer NOT NULL CHECK (orders >= 0),
  -- What it found to be wrong and nobody had accepted.
  faults integer NOT NULL CHECK (faults >= 0)
);
--> statement-breakpoint
REVOKE DELETE ON ledger_check_runs FROM sp_app;
--> statement-breakpoint

-- What came since a moment: orders, postings and movements at Stripe. Postings are also exported by day
-- (M2.35).
CREATE INDEX orders_changed ON orders (updated_at);
--> statement-breakpoint
CREATE INDEX ledger_entry_groups_posted ON ledger_entry_groups (created_at);
--> statement-breakpoint
CREATE INDEX stripe_balance_transactions_stored ON stripe_balance_transactions (stored_at);
--> statement-breakpoint
-- A streamer's boosted sales, five at most.
CREATE INDEX ledger_entries_boosts ON ledger_entries (account_id) WHERE line = 'boost';
--> statement-breakpoint

-- What was found by comparing the books is over as soon as they agree: a ledger check finds nothing wrong
-- any more, or both sides have what only one had. The item closes then. Nobody decided anything, so it is
-- neither a founder's decision nor a rule's.
ALTER TABLE founder_queue_items DROP CONSTRAINT founder_queue_items_status_check;
--> statement-breakpoint
ALTER TABLE founder_queue_items ADD CONSTRAINT founder_queue_items_status_check
  CHECK (status IN ('open', 'resolved', 'defaulted', 'cleared'));
--> statement-breakpoint
-- As in 0060, with that.
CREATE OR REPLACE FUNCTION founder_queue_items_decided_once() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.status <> 'open' THEN
    RAISE EXCEPTION 'a decided queue item is final' USING ERRCODE = 'restrict_violation';
  END IF;
  -- A default can be withdrawn (a fraud flag arrived since, P36), never changed or added.
  IF (NEW.default_action IS DISTINCT FROM OLD.default_action OR NEW.default_at IS DISTINCT FROM OLD.default_at)
      AND (NEW.default_action IS NOT NULL OR NEW.status <> 'open') THEN
    RAISE EXCEPTION 'a queue item keeps its default, or has it withdrawn' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.status = 'resolved' AND NOT EXISTS (
      SELECT 1 FROM founders f JOIN users u ON u.id = f.user_id
      WHERE f.user_id = NEW.resolved_by AND u.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'only a founder decides a queue item' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.status = 'defaulted' AND (OLD.default_at IS NULL OR NEW.resolved_at < OLD.default_at
      OR NEW.resolution IS DISTINCT FROM OLD.default_action) THEN
    RAISE EXCEPTION 'a queue item defaults only to its own rule, at its deadline' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.status = 'cleared'
      AND (NEW.kind NOT IN ('invariant', 'reconciliation') OR NEW.resolution IS DISTINCT FROM 'cleared') THEN
    RAISE EXCEPTION 'only what was found by comparing the books closes by itself'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION founder_queue_items_audited() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
      SELECT 1 FROM audit_log a
      WHERE a.entity = 'founder_queue_item:' || NEW.id::text
        AND CASE NEW.status
          WHEN 'resolved' THEN a.action = 'founder_queue.decide'
            AND a.actor = 'founder:' || NEW.resolved_by::text AND a.at = NEW.resolved_at
          WHEN 'defaulted' THEN a.action = 'founder_queue.default'
            AND a.actor LIKE 'system:%' AND a.at = NEW.resolved_at
          WHEN 'cleared' THEN a.action = 'founder_queue.clear'
            AND a.actor LIKE 'system:%' AND a.at = NEW.resolved_at
          ELSE a.action = 'founder_queue.withdraw_default' AND a.actor LIKE 'system:%'
            AND a.reason IS NOT NULL
        END) THEN
    RAISE EXCEPTION 'queue item % changed without an audit row', NEW.id USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NULL;
END
$$;

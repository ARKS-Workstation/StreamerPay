-- The founder queue's rules (M1b.1a, plan 14.2, P36), on the table 0012 made. One open item per
-- subject and kind, an urgent mark for what cannot wait for the weekly review, and decisions that
-- happen once: by a live founder, or by the item's own rule at its deadline, each with its audit
-- row by COMMIT.

ALTER TABLE founder_queue_items
  -- Founders are told at once (legal and press replies, 14.2), not in the weekly digest.
  ADD COLUMN urgent boolean NOT NULL DEFAULT false;
--> statement-breakpoint
-- Opening the same thing twice at once opens one item.
CREATE UNIQUE INDEX founder_queue_items_one_open ON founder_queue_items (kind, subject)
  WHERE status = 'open';
--> statement-breakpoint
CREATE INDEX founder_queue_items_due ON founder_queue_items (default_at)
  WHERE status = 'open' AND default_at IS NOT NULL;
--> statement-breakpoint
CREATE INDEX founder_queue_items_decided ON founder_queue_items (resolved_at DESC, id DESC)
  WHERE status <> 'open';
--> statement-breakpoint

-- The application opens items and decides them, nothing else: an item is always opened as open, and
-- what it is about and its evidence never change.
REVOKE INSERT, UPDATE ON founder_queue_items FROM sp_app;
--> statement-breakpoint
GRANT INSERT (id, kind, subject, evidence, default_action, default_at, urgent, created_at)
  ON founder_queue_items TO sp_app;
--> statement-breakpoint
GRANT UPDATE (default_action, default_at, status, resolution, resolved_by, resolved_at)
  ON founder_queue_items TO sp_app;
--> statement-breakpoint

CREATE FUNCTION founder_queue_items_decided_once() RETURNS trigger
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
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER founder_queue_items_decided_once BEFORE UPDATE ON founder_queue_items
  FOR EACH ROW EXECUTE FUNCTION founder_queue_items_decided_once();
--> statement-breakpoint

-- Every decision, and every default withdrawn, has its audit row by COMMIT (withAudit writes it in
-- the transaction that made the change).
CREATE FUNCTION founder_queue_items_audited() RETURNS trigger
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
          ELSE a.action = 'founder_queue.withdraw_default' AND a.actor LIKE 'system:%'
            AND a.reason IS NOT NULL
        END) THEN
    RAISE EXCEPTION 'queue item % changed without an audit row', NEW.id USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER founder_queue_items_audited AFTER UPDATE ON founder_queue_items
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.* IS DISTINCT FROM NEW.*)
  EXECUTE FUNCTION founder_queue_items_audited();
--> statement-breakpoint

-- Who has had which week's digest (P36 part 3): each founder gets one a week, whatever restarts or
-- fails in between.
CREATE TABLE founder_digests (
  -- The Monday the digest belongs to.
  week date NOT NULL CHECK (extract(isodow FROM week) = 1),
  founder_id uuid NOT NULL REFERENCES users (id),
  -- unreachable: the mailer will not send to this address (a bounce, or an address it refuses).
  outcome text NOT NULL CHECK (outcome IN ('sent', 'unreachable')),
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (week, founder_id)
);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON founder_digests FROM sp_app;

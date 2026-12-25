-- Leaving, and coming back (Creator Terms 30.7; Privacy Policy 23.2).

-- Whoever deletes their account and comes back finds a warning, an announced closing or a confirmed
-- review where it was (27.5, 27.13, 30.10). Their cases ended with the account, so by leaving for a day
-- somebody could make the days of a warning start over, or keep an account that we have to close.
CREATE OR REPLACE FUNCTION account_cases_decided_once() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  -- But one that ended because they left is open again once they are back, and else as it was.
  IF OLD.outcome = 'closed' AND NEW.ended_at IS NULL AND NEW.outcome IS NULL
      AND to_jsonb(NEW) - 'ended_at' - 'outcome' = to_jsonb(OLD) - 'ended_at' - 'outcome'
      AND EXISTS (SELECT 1 FROM creators WHERE id = OLD.creator_id AND status <> 'closed') THEN
    RETURN NEW;
  END IF;
  IF OLD.ended_at IS NOT NULL
      OR (OLD.suspended_at IS NOT NULL AND
          (NEW.suspended_at, NEW.suspended_by, NEW.suspended_for, NEW.facts, NEW.facts_withheld)
          IS DISTINCT FROM
          (OLD.suspended_at, OLD.suspended_by, OLD.suspended_for, OLD.facts, OLD.facts_withheld))
      OR (OLD.reviewed_at IS NOT NULL
          AND (NEW.reviewed_at, NEW.finding) IS DISTINCT FROM (OLD.reviewed_at, OLD.finding))
      OR (OLD.closing_id IS NOT NULL AND NEW.closing_id IS NOT NULL
          AND (NEW.closing_for, NEW.closing_id) IS DISTINCT FROM (OLD.closing_for, OLD.closing_id))
  THEN
    RAISE EXCEPTION 'what was decided about an account stays as it was' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
GRANT UPDATE (ended_at, outcome) ON account_cases TO sp_definer;
--> statement-breakpoint

-- How the email of a notice went, once the record of that email is deleted with the account: the days
-- that a notice gives somebody count from when it reached them (34.8).
ALTER TABLE account_notices
  ADD COLUMN emailed_at timestamptz,
  ADD COLUMN undelivered boolean NOT NULL DEFAULT false;
--> statement-breakpoint
GRANT SELECT, UPDATE (emailed_at, undelivered) ON account_notices TO sp_definer;
--> statement-breakpoint

-- Streamers from the form who joined and left. Their record goes with the account, and a newer export of
-- the form still has their row: they would be invited all over again (policy 6.5). What stays is a keyed
-- hash of their simplified address. No key is ever in the database, so the closing writes the address
-- down as it is, and the worker hashes it within the hour (`left-leads.ts`).
CREATE TABLE left_leads (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  address text,
  address_hash text CHECK (address_hash ~ '^[0-9a-f]{64}$'),
  key_version smallint CHECK (key_version > 0),
  left_at timestamptz NOT NULL,
  CONSTRAINT left_leads_hashed CHECK (
    num_nonnulls(address, address_hash) = 1 AND (address_hash IS NULL) = (key_version IS NULL))
);
--> statement-breakpoint
REVOKE ALL ON left_leads FROM sp_app;
--> statement-breakpoint
GRANT SELECT, UPDATE (address, address_hash, key_version), DELETE ON left_leads TO sp_app;
--> statement-breakpoint
GRANT INSERT ON left_leads TO sp_definer;
--> statement-breakpoint

GRANT CREATE ON SCHEMA public TO sp_definer;
--> statement-breakpoint
SET LOCAL ROLE sp_definer;
--> statement-breakpoint
-- As in 0245, and it keeps the two things above.
CREATE OR REPLACE FUNCTION forget_closed_creator(p_creator uuid, p_before timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  person uuid;
  closure record;
  lead uuid;
  emails uuid[];
BEGIN
  SELECT user_id INTO person FROM creators WHERE id = p_creator AND status = 'closed';
  IF person IS NULL THEN
    RAISE EXCEPTION 'account % is not closed', p_creator USING ERRCODE = 'check_violation';
  END IF;
  SELECT closed_at, cause INTO STRICT closure FROM creator_closures
  WHERE creator_id = p_creator AND reopened_at IS NULL;
  SELECT id INTO lead FROM leads WHERE creator_id = p_creator;
  IF closure.cause = 'unfinished' THEN
    UPDATE inbound_replies SET creator_id = NULL, lead_id = lead WHERE creator_id = p_creator;
    lead := NULL;
  ELSIF p_before IS NULL THEN
    UPDATE inbound_replies SET creator_id = p_creator, lead_id = NULL
    WHERE lead_id = lead
       OR (lead_id IS NULL AND creator_id IS NULL
           AND sender = (SELECT email FROM users WHERE id = person));
  END IF;

  SELECT array_agg(id) INTO emails FROM messages
  WHERE (creator_id = p_creator OR lead_id = lead)
    AND (p_before IS NULL OR coalesce(sent_at, cancelled_at) < p_before);
  UPDATE account_notices n
  SET emailed_at = m.sent_at, undelivered = m.sent_at IS NULL OR EXISTS (
    SELECT 1 FROM email_harm h WHERE h.provider_id = m.provider_id AND h.reason = 'bounce'
  )
  FROM messages m WHERE m.id = n.message_id AND m.id = ANY (emails);
  DELETE FROM reply_answers WHERE message_id = ANY (emails);
  DELETE FROM messages WHERE id = ANY (emails);
  DELETE FROM inbound_replies r
  WHERE r.creator_id = p_creator
    AND CASE WHEN r.received_at > closure.closed_at THEN r.settled_at < p_before
             ELSE r.settled_at IS NOT NULL OR closure.closed_at < p_before END
    AND NOT EXISTS (SELECT 1 FROM reply_answers a WHERE a.reply_id = r.id);
  INSERT INTO left_leads (address, left_at)
  SELECT email_normalized, closure.closed_at FROM leads WHERE id = lead;
  DELETE FROM leads WHERE id = lead;
  DELETE FROM account_sightings WHERE user_id = person;
  DELETE FROM page_takedowns WHERE creator_id = p_creator;
  DELETE FROM badge_settings WHERE creator_id = p_creator;
  DELETE FROM sale_events WHERE creator_id = p_creator;
END
$$;
--> statement-breakpoint
-- As in 0103, and it opens their cases again.
CREATE OR REPLACE FUNCTION reopen_closed_creator(p_creator uuid, p_user uuid, p_at timestamptz) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  closure record;
  now_is text;
BEGIN
  SELECT x.id, x.closed_at, x.cause, x.suspended, c.user_id INTO closure
  FROM creators c JOIN creator_closures x ON x.creator_id = c.id
  WHERE c.id = p_creator AND c.status = 'closed' AND x.reopened_at IS NULL
    AND (x.cause = 'asked' OR x.may_return_at IS NOT NULL);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the owner of account % cannot come back to it', p_creator
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'account % is deleted', p_user USING ERRCODE = 'check_violation';
  END IF;
  now_is := CASE WHEN closure.suspended THEN 'suspended' ELSE 'active' END;
  UPDATE creators SET user_id = p_user, status = now_is WHERE id = p_creator;
  UPDATE creator_closures
  SET reopened_at = greatest(p_at, closure.closed_at), closed_user_id = closure.user_id
  WHERE id = closure.id;
  -- What a founder had begun about the account goes on where it was, since they ended it by leaving.
  -- Not so when we closed it: that was how the case ended.
  IF closure.cause = 'asked' THEN
    UPDATE account_cases SET ended_at = NULL, outcome = NULL
    WHERE creator_id = p_creator AND outcome = 'closed' AND ended_at >= closure.closed_at;
  END IF;
  RETURN now_is;
END
$$;
--> statement-breakpoint
SET LOCAL ROLE sp_migrator;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM sp_definer;

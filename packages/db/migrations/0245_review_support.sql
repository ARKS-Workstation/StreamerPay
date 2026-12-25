-- M2 review: what somebody writes to us after they closed their account, while money is on its way to
-- them (policy 23.1; `kept-accounts.ts`).

-- Whose address a reply comes from is asked of the closed accounts too, whose address we have kept.
CREATE INDEX users_email_normalized_kept ON users (email_normalized)
  WHERE deleted_at IS NOT NULL AND email_normalized IS NOT NULL;
--> statement-breakpoint

-- As sp_definer from here, as in 0101 and 0102.
GRANT CREATE ON SCHEMA public TO sp_definer;
--> statement-breakpoint
SET LOCAL ROLE sp_definer;
--> statement-breakpoint
-- As in 0102, but for a reply that came after the closing: about the money that we still owe, say. It
-- stays until somebody has dealt with it, and goes as our emails since the closing do, once that was
-- before `p_before`.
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
  DELETE FROM reply_answers WHERE message_id = ANY (emails);
  DELETE FROM messages WHERE id = ANY (emails);
  DELETE FROM inbound_replies r
  WHERE r.creator_id = p_creator
    AND CASE WHEN r.received_at > closure.closed_at THEN r.settled_at < p_before
             ELSE r.settled_at IS NOT NULL OR closure.closed_at < p_before END
    AND NOT EXISTS (SELECT 1 FROM reply_answers a WHERE a.reply_id = r.id);
  DELETE FROM leads WHERE id = lead;
  DELETE FROM account_sightings WHERE user_id = person;
  DELETE FROM page_takedowns WHERE creator_id = p_creator;
  DELETE FROM badge_settings WHERE creator_id = p_creator;
  DELETE FROM sale_events WHERE creator_id = p_creator;
END
$$;
--> statement-breakpoint
SET LOCAL ROLE sp_migrator;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM sp_definer;

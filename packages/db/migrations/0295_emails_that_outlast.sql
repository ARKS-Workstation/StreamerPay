-- The emails of a closed account that something still depends on (Creator Terms 16.9, 16.10 and 30.5;
-- plan 13). Closing deleted all of them, and two kinds have to outlast it.

-- Whether an email has the link to a streamer's first bank details, and these do not count yet. They
-- count 7 days after it went out, unless it bounced, and nothing else says when it did or whether.
CREATE FUNCTION first_details_wait_for(p_message uuid) RETURNS boolean
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM payout_profiles p
    WHERE p.message_id = p_message AND p.verified_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM payout_profiles n WHERE n.creator_id = p.creator_id AND n.version > p.version
    )
  )
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION first_details_wait_for(uuid) TO sp_app, sp_definer;
--> statement-breakpoint
GRANT SELECT (creator_id, version, verified_at, message_id) ON payout_profiles TO sp_definer;
--> statement-breakpoint

GRANT CREATE ON SCHEMA public TO sp_definer;
--> statement-breakpoint
SET LOCAL ROLE sp_definer;
--> statement-breakpoint
-- As in 0260, but for those two. The second kind has not gone yet, and tells the owner who got in, or that
-- a payout waits for new bank details: somebody else may have done that, and have closed the account too.
-- Once such an email went, and once the details count, the daily run deletes it like the others.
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

  SELECT array_agg(m.id) INTO emails FROM messages m
  WHERE (m.creator_id = p_creator OR m.lead_id = lead)
    AND (p_before IS NULL OR coalesce(m.sent_at, m.cancelled_at) < p_before)
    AND NOT first_details_wait_for(m.id)
    AND NOT (m.sent_at IS NULL AND m.cancelled_at IS NULL AND (
      m.template_id = 'account.came_back' OR EXISTS (
        SELECT 1 FROM account_notices n
        WHERE n.creator_id = p_creator AND n.message_id = m.id AND n.kind IN ('sign_in', 'hold')
      )
    ));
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
SET LOCAL ROLE sp_migrator;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM sp_definer;

-- What the Privacy Policy gives a period to is deleted once the period is over (M1b.47;
-- content/legal/privacy.md sections 5 to 8 and 20; docs/db.md "How long things are kept"). The
-- application may not delete most of these rows, so the functions below do, as sp_definer, and each
-- of them refuses what is not old enough, whoever asks.

-- An account without a person. When somebody's account goes, the row that their code, their sales
-- and the terms they agreed to point to stays, and says nothing about them any more.
ALTER TABLE users
  ALTER COLUMN email DROP NOT NULL,
  ALTER COLUMN email_normalized DROP NOT NULL,
  ADD CONSTRAINT users_address CHECK (
    (email IS NULL) = (email_normalized IS NULL) AND (email IS NOT NULL OR deleted_at IS NOT NULL)
  );
--> statement-breakpoint

-- When a streamer's account was closed, and why.
CREATE TABLE creator_closures (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  creator_id uuid NOT NULL REFERENCES creators (id),
  closed_at timestamptz NOT NULL,
  -- `unfinished`: they signed in and never agreed to the Creator Terms (Creator Terms 1.8).
  cause text NOT NULL CHECK (cause IN ('unfinished')),
  -- When their totals and milestones were deleted (policy 20.6).
  counts_deleted_at timestamptz
);
--> statement-breakpoint
CREATE UNIQUE INDEX creator_closures_creator ON creator_closures (creator_id);
--> statement-breakpoint
CREATE INDEX creator_closures_counts ON creator_closures (closed_at)
  WHERE counts_deleted_at IS NULL;
--> statement-breakpoint
REVOKE UPDATE, DELETE ON creator_closures FROM sp_app;
--> statement-breakpoint

-- When a game's notify-me list closed: as it went on sale, or left the store. Whoever then got no
-- launch email is forgotten counting from here.
ALTER TABLE games ADD COLUMN notify_closed_at timestamptz;
--> statement-breakpoint
UPDATE games SET notify_closed_at = now() WHERE status IN ('on_sale', 'retired');
--> statement-breakpoint
ALTER TABLE games ADD CONSTRAINT games_notify_closed
  CHECK ((status IN ('on_sale', 'retired')) = (notify_closed_at IS NOT NULL));
--> statement-breakpoint
CREATE FUNCTION games_notify_closed() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.notify_closed_at := CASE WHEN NEW.status IN ('on_sale', 'retired')
    THEN coalesce(NEW.notify_closed_at, now()) END;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER games_notify_closed BEFORE INSERT OR UPDATE OF status ON games
  FOR EACH ROW EXECUTE FUNCTION games_notify_closed();
--> statement-breakpoint

-- What the job looks for by age alone.
CREATE INDEX account_sightings_seen ON account_sightings (seen_at);
--> statement-breakpoint
CREATE INDEX notify_signups_created ON notify_signups (created_at);
--> statement-breakpoint

-- A Twitch channel whose streamer comes back with a new account is watched for that account.
GRANT UPDATE (creator_id) ON eventsub_subscriptions TO sp_app;
--> statement-breakpoint
-- An account is emptied and never deleted, and a lead goes with all that we wrote to them.
REVOKE DELETE ON users, creators, leads FROM sp_app;
--> statement-breakpoint

-- What we know of an email by its own number (0025, 0081) goes with it, whatever deletes it.
CREATE FUNCTION messages_gone() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  DELETE FROM email_harm h USING gone WHERE h.provider_id = gone.provider_id;
  DELETE FROM message_send_attempts a USING gone WHERE a.message_id = gone.id;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER messages_gone AFTER DELETE ON messages
  REFERENCING OLD TABLE AS gone
  FOR EACH STATEMENT EXECUTE FUNCTION messages_gone();
--> statement-breakpoint

-- The stages somebody reached are still never changed or deleted (0003), with one exception: a
-- closed account's, by the function that deletes them after 24 months.
CREATE FUNCTION funnel_events_append_only() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_user = 'sp_definer' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END
$$;
--> statement-breakpoint
DROP TRIGGER funnel_events_append_only ON funnel_events;
--> statement-breakpoint
CREATE TRIGGER funnel_events_append_only BEFORE UPDATE OR DELETE ON funnel_events
  FOR EACH ROW EXECUTE FUNCTION funnel_events_append_only();
--> statement-breakpoint

-- The periods that the functions below hold to, by their names in RETENTION_DAYS (@sp/config; a
-- test keeps the two equal).
CREATE FUNCTION retention_days(p_what text) RETURNS integer
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE p_what
    WHEN 'sightings' THEN 90
    WHEN 'unconfirmedSignups' THEN 30
    WHEN 'launchSignups' THEN 90
    WHEN 'signupNetworks' THEN 90
    WHEN 'leads' THEN 365
    WHEN 'replies' THEN 365
    WHEN 'notices' THEN 90
    WHEN 'queueItems' THEN 730
    WHEN 'closedCounts' THEN 730
  END
$$;
--> statement-breakpoint
-- Refuses to delete what is younger than its period. A day is let through, since the clock of
-- whoever asks need not be this one.
CREATE FUNCTION check_period_over(p_what text, p_before timestamptz) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF (p_before <= clock_timestamp() - make_interval(days => retention_days(p_what) - 1)) IS NOT TRUE THEN
    RAISE EXCEPTION '% are kept for % days', p_what, retention_days(p_what)
      USING ERRCODE = 'check_violation';
  END IF;
END
$$;
--> statement-breakpoint
-- When we last wrote to a lead, or are going to: an email that waits, or a wave they are in.
-- Somebody we never wrote to counts from when we got their address.
CREATE FUNCTION lead_last_written(p_lead uuid) RETURNS timestamptz
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT greatest(l.created_at, w.starts_at, (
    SELECT max(coalesce(m.sent_at, m.created_at)) FROM messages m
    WHERE m.lead_id = l.id AND m.cancelled_at IS NULL
  ))
  FROM leads l LEFT JOIN lead_waves w ON w.id = l.wave_id AND w.cancelled_at IS NULL
  WHERE l.id = p_lead
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION retention_days(text), check_period_over(text, timestamptz),
  lead_last_written(uuid) TO sp_definer;
--> statement-breakpoint

-- What the functions need, and no more. The right to update leads is what holding one takes.
GRANT SELECT ON leads, lead_waves, messages, inbound_replies, reply_answers, notify_signups, games,
  account_sightings, founder_queue_items, email_harm, message_send_attempts, visit_totals,
  command_hits, funnel_events, creator_closures TO sp_definer;
--> statement-breakpoint
GRANT DELETE ON leads, messages, inbound_replies, reply_answers, notify_signups, account_sightings,
  founder_queue_items, email_harm, message_send_attempts, visit_totals, command_hits, funnel_events
  TO sp_definer;
--> statement-breakpoint
GRANT UPDATE (creator_id) ON leads TO sp_definer;
--> statement-breakpoint
GRANT UPDATE (lead_id, creator_id) ON inbound_replies TO sp_definer;
--> statement-breakpoint
GRANT UPDATE (ip_hmac, ip_key_version) ON notify_signups TO sp_definer;
--> statement-breakpoint
GRANT INSERT (deleted_at) ON users TO sp_definer;
--> statement-breakpoint
GRANT UPDATE (user_id, activated_at, invite_unlocked_at) ON creators TO sp_definer;
--> statement-breakpoint
GRANT UPDATE (counts_deleted_at) ON creator_closures TO sp_definer;
--> statement-breakpoint

-- As sp_definer from here (0100 lets this migration give it CREATE for as long as it takes). Each
-- function deletes `p_limit` at most, the oldest first, and says how many.
GRANT CREATE ON SCHEMA public TO sp_definer;
--> statement-breakpoint
SET LOCAL ROLE sp_definer;
--> statement-breakpoint

-- Where a streamer opened their dashboard from (policy 7.5).
CREATE FUNCTION forget_sightings(p_before timestamptz, p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  gone integer;
BEGIN
  PERFORM check_period_over('sightings', p_before);
  DELETE FROM account_sightings WHERE id IN (
    SELECT id FROM account_sightings WHERE seen_at < p_before ORDER BY seen_at, id LIMIT p_limit
  );
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END
$$;
--> statement-breakpoint

-- Notify-me sign-ups that nobody confirmed (policy 5.1). The email about one goes with it (0037).
CREATE FUNCTION forget_unconfirmed_signups(p_before timestamptz, p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  gone integer;
BEGIN
  PERFORM check_period_over('unconfirmedSignups', p_before);
  DELETE FROM notify_signups WHERE confirmed_at IS NULL AND id IN (
    SELECT id FROM notify_signups WHERE confirmed_at IS NULL AND created_at < p_before
    ORDER BY created_at, id LIMIT p_limit
  );
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END
$$;
--> statement-breakpoint

-- Confirmed ones, counting from their launch email, or from when the list closed for whoever got
-- none. While one waits to be sent, nothing goes.
CREATE FUNCTION forget_launch_signups(p_before timestamptz, p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  gone integer;
BEGIN
  PERFORM check_period_over('launchSignups', p_before);
  DELETE FROM notify_signups WHERE id IN (
    SELECT s.id FROM notify_signups s JOIN games g ON g.id = s.game_id
    CROSS JOIN LATERAL (
      SELECT max(m.sent_at) AS sent_at,
             count(*) FILTER (WHERE m.sent_at IS NULL AND m.cancelled_at IS NULL) AS waiting
      FROM messages m WHERE m.notify_signup_id = s.id AND m.kind = 'launch'
    ) launch
    WHERE s.confirmed_at IS NOT NULL AND g.notify_closed_at IS NOT NULL AND launch.waiting = 0
      AND coalesce(launch.sent_at, g.notify_closed_at) < p_before
    ORDER BY s.created_at, s.id LIMIT p_limit
  );
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END
$$;
--> statement-breakpoint

-- The hash of the network that a sign-up came from. The sign-up itself stays.
CREATE FUNCTION forget_signup_networks(p_before timestamptz, p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  gone integer;
BEGIN
  PERFORM check_period_over('signupNetworks', p_before);
  UPDATE notify_signups SET ip_hmac = NULL, ip_key_version = NULL WHERE id IN (
    SELECT id FROM notify_signups WHERE ip_hmac IS NOT NULL AND created_at < p_before
    ORDER BY created_at, id LIMIT p_limit
  );
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END
$$;
--> statement-breakpoint

-- Streamers from the form who have not joined, with every email we wrote to them (policy 6.3).
-- Whoever waits for something from us stays until they have it. A reply has a period of its own,
-- and until then it is a stranger's. What they did (`funnel_events`) stays under a number that
-- nobody has any more.
CREATE FUNCTION forget_leads(p_before timestamptz, p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  due uuid[];
  gone integer;
BEGIN
  PERFORM check_period_over('leads', p_before);
  SELECT array_agg(id) INTO due FROM (
    SELECT l.id FROM leads l
    WHERE l.creator_id IS NULL AND l.created_at < p_before AND lead_last_written(l.id) < p_before
      AND NOT EXISTS (
        SELECT 1 FROM inbound_replies r WHERE r.lead_id = l.id AND r.settled_at IS NULL
      )
    ORDER BY l.created_at, l.id LIMIT p_limit
    FOR UPDATE OF l SKIP LOCKED
  ) held;
  -- Looked at again now that they are held: nobody writes to one, or joins with one, from here on.
  SELECT array_agg(l.id) INTO due FROM leads l
  WHERE l.id = ANY (due) AND lead_last_written(l.id) < p_before
    AND NOT EXISTS (
      SELECT 1 FROM inbound_replies r WHERE r.lead_id = l.id AND r.settled_at IS NULL
    );
  UPDATE inbound_replies SET lead_id = NULL WHERE lead_id = ANY (due);
  DELETE FROM reply_answers a USING messages m WHERE a.message_id = m.id AND m.lead_id = ANY (due);
  DELETE FROM messages WHERE lead_id = ANY (due);
  DELETE FROM leads WHERE id = ANY (due);
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END
$$;
--> statement-breakpoint

-- What people wrote to us, with the draft of an answer and the answer itself (policy 6.3, 7.8).
CREATE FUNCTION forget_replies(p_before timestamptz, p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  gone integer;
BEGIN
  PERFORM check_period_over('replies', p_before);
  DELETE FROM inbound_replies WHERE id IN (
    SELECT id FROM inbound_replies WHERE received_at < p_before
    ORDER BY received_at, id LIMIT p_limit
  );
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END
$$;
--> statement-breakpoint

-- Bounces and complaints about an email that has no row of its own: an alert to a founder, or one
-- that was deleted before its provider told us (policy 6.3). The others go with their email.
CREATE FUNCTION forget_email_notices(p_before timestamptz, p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  gone integer;
BEGIN
  PERFORM check_period_over('notices', p_before);
  DELETE FROM email_harm WHERE (provider_id, reason) IN (
    SELECT h.provider_id, h.reason FROM email_harm h
    WHERE h.at < p_before
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.provider_id = h.provider_id)
    ORDER BY h.at, h.provider_id LIMIT p_limit
  );
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END
$$;
--> statement-breakpoint

-- What the founders decided, or what happened when they did not (policy 20.8). The log keeps who
-- decided what.
CREATE FUNCTION forget_queue_items(p_before timestamptz, p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  gone integer;
BEGIN
  PERFORM check_period_over('queueItems', p_before);
  DELETE FROM founder_queue_items WHERE id IN (
    SELECT q.id FROM founder_queue_items q
    WHERE q.status <> 'open' AND q.resolved_at < p_before
      -- An answer goes with its reply, long before this.
      AND NOT EXISTS (SELECT 1 FROM reply_answers a WHERE a.queue_item_id = q.id)
    ORDER BY q.resolved_at, q.id LIMIT p_limit
  );
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END
$$;
--> statement-breakpoint

-- The totals and milestones of a closed account (policy 20.6). How many accounts there were.
CREATE FUNCTION forget_closed_counts(p_before timestamptz, p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  due uuid[];
BEGIN
  PERFORM check_period_over('closedCounts', p_before);
  SELECT array_agg(creator_id) INTO due FROM (
    SELECT creator_id FROM creator_closures
    WHERE counts_deleted_at IS NULL AND closed_at < p_before
    ORDER BY closed_at, id LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  ) held;
  DELETE FROM visit_totals WHERE code_id IN (SELECT id FROM creator_codes WHERE creator_id = ANY (due));
  DELETE FROM command_hits WHERE code_id IN (SELECT id FROM creator_codes WHERE creator_id = ANY (due));
  DELETE FROM funnel_events WHERE subject_id = ANY (due);
  UPDATE creators SET activated_at = NULL, invite_unlocked_at = NULL WHERE id = ANY (due);
  UPDATE creator_closures SET counts_deleted_at = clock_timestamp() WHERE creator_id = ANY (due);
  RETURN coalesce(cardinality(due), 0);
END
$$;
--> statement-breakpoint

-- What an account that is closed leaves in tables from which the application deletes nothing: the
-- emails to it, with our answers among them, and where its dashboard was opened from. What its
-- owner wrote to us is a lead's again, if they came from the form, or else a stranger's, for as
-- long as we keep it.
CREATE FUNCTION forget_closed_creator(p_creator uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  person uuid;
BEGIN
  SELECT user_id INTO person FROM creators WHERE id = p_creator AND status = 'closed';
  IF person IS NULL THEN
    RAISE EXCEPTION 'account % is not closed', p_creator USING ERRCODE = 'check_violation';
  END IF;
  UPDATE inbound_replies
  SET creator_id = NULL, lead_id = (SELECT id FROM leads WHERE creator_id = p_creator)
  WHERE creator_id = p_creator;
  DELETE FROM reply_answers a USING messages m WHERE a.message_id = m.id AND m.creator_id = p_creator;
  DELETE FROM messages WHERE creator_id = p_creator;
  DELETE FROM account_sightings WHERE user_id = person;
END
$$;
--> statement-breakpoint

-- Takes a closed streamer's account off the person it was of, who keeps their own: they bought a
-- game, or are a founder. Their code and page name stay taken, by an account that is nobody's.
CREATE FUNCTION release_closed_creator(p_creator uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  nobody uuid;
BEGIN
  INSERT INTO users (deleted_at) VALUES (clock_timestamp()) RETURNING id INTO nobody;
  UPDATE creators SET user_id = nobody WHERE id = p_creator AND status = 'closed';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'account % is not closed', p_creator USING ERRCODE = 'check_violation';
  END IF;
END
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION
  forget_sightings(timestamptz, integer),
  forget_unconfirmed_signups(timestamptz, integer),
  forget_launch_signups(timestamptz, integer),
  forget_signup_networks(timestamptz, integer),
  forget_leads(timestamptz, integer),
  forget_replies(timestamptz, integer),
  forget_email_notices(timestamptz, integer),
  forget_queue_items(timestamptz, integer),
  forget_closed_counts(timestamptz, integer),
  forget_closed_creator(uuid),
  release_closed_creator(uuid)
TO sp_app;
--> statement-breakpoint
SET LOCAL ROLE sp_migrator;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM sp_definer;

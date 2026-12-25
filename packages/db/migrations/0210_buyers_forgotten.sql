-- What the Privacy Policy gives a period to about buyers and players (M2.41; content/legal/privacy.md
-- sections 8, 9 and 20; docs/db.md "How long things are kept"). As in 0101, the application may not
-- delete these itself: functions that run as sp_definer do, and each refuses what is not old enough,
-- whoever asks.

-- The periods that those functions hold to, by their names in RETENTION_DAYS (@sp/config; a test
-- keeps the two equal). A row for each, so that two migrations that add one cannot undo each other.
CREATE TABLE retention_periods (
  what text PRIMARY KEY,
  days integer NOT NULL CHECK (days > 0)
);
--> statement-breakpoint
REVOKE ALL ON retention_periods FROM sp_app;
--> statement-breakpoint
GRANT SELECT ON retention_periods TO sp_app, sp_definer;
--> statement-breakpoint
INSERT INTO retention_periods (what, days) VALUES
  ('sightings', 90), ('unconfirmedSignups', 30), ('launchSignups', 90), ('signupNetworks', 90),
  ('leads', 365), ('replies', 365), ('notices', 90), ('queueItems', 730), ('accountCases', 730),
  ('closedCounts', 730), ('orderNetworks', 90), ('orderTraces', 393), ('paymentMessages', 90),
  ('downloads', 393), ('playSessions', 393), ('goneGames', 30);
--> statement-breakpoint
-- That of the support threads, once there is one (0200).
INSERT INTO retention_periods (what, days)
SELECT 'support', retention_days('support') WHERE retention_days('support') IS NOT NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION retention_days(p_what text) RETURNS integer
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT days FROM retention_periods WHERE what = p_what
$$;
--> statement-breakpoint

-- How many minutes a licence was played in the sessions that are deleted by now. `playedMinutes`
-- (@sp/db) adds those of the sessions that are still there.
ALTER TABLE entitlements ADD COLUMN earlier_minutes integer NOT NULL DEFAULT 0
  CHECK (earlier_minutes >= 0);
--> statement-breakpoint

-- What the job looks for by age alone. An order leaves the first two as it is dealt with.
CREATE INDEX orders_networks_kept ON orders (created_at) WHERE ip_hmac IS NOT NULL;
--> statement-breakpoint
CREATE INDEX orders_traces_kept ON orders (created_at)
  WHERE device_id IS NOT NULL OR ip_country IS NOT NULL OR card_fingerprint IS NOT NULL;
--> statement-breakpoint
CREATE INDEX stripe_events_processed ON stripe_events (processed_at) WHERE processed_at IS NOT NULL;
--> statement-breakpoint
CREATE INDEX downloads_created ON downloads (created_at);
--> statement-breakpoint
CREATE INDEX play_sessions_started ON play_sessions (started_at);
--> statement-breakpoint
CREATE INDEX entitlements_gone ON entitlements (revoked_at) WHERE status = 'revoked';
--> statement-breakpoint

-- What the functions need besides what they have since 0101 and 0102.
GRANT SELECT, DELETE ON stripe_events TO sp_definer;
--> statement-breakpoint
GRANT UPDATE (ip_hmac, ip_key_version, ip_hmac_earlier, device_id, ip_country, card_fingerprint)
  ON orders TO sp_definer;
--> statement-breakpoint
GRANT UPDATE (earlier_minutes) ON entitlements TO sp_definer;
--> statement-breakpoint

-- As sp_definer from here, as in 0101. Each function deals with `p_limit` at most, the oldest first.
-- Where an order is still open, everything that may help to answer for it stays (policy 20.7).
GRANT CREATE ON SCHEMA public TO sp_definer;
--> statement-breakpoint
SET LOCAL ROLE sp_definer;
--> statement-breakpoint

-- The hash of the network that an order came from (policy 8.1).
CREATE FUNCTION forget_order_networks(p_before timestamptz, p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  gone integer;
BEGIN
  PERFORM check_period_over('orderNetworks', p_before);
  UPDATE orders SET ip_hmac = NULL, ip_key_version = NULL, ip_hmac_earlier = '{}'
  WHERE id IN (
    SELECT o.id FROM orders o
    WHERE o.ip_hmac IS NOT NULL AND o.created_at < p_before AND NOT order_is_open(o.id)
    ORDER BY o.created_at, o.id LIMIT p_limit
  );
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END
$$;
--> statement-breakpoint

-- The hash of the device, the country of the network and the fingerprint of the card (8.1, 8.2).
CREATE FUNCTION forget_order_traces(p_before timestamptz, p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  gone integer;
BEGIN
  PERFORM check_period_over('orderTraces', p_before);
  UPDATE orders SET device_id = NULL, ip_country = NULL, card_fingerprint = NULL
  WHERE id IN (
    SELECT o.id FROM orders o
    WHERE (o.device_id IS NOT NULL OR o.ip_country IS NOT NULL OR o.card_fingerprint IS NOT NULL)
      AND o.created_at < p_before AND NOT order_is_open(o.id)
    ORDER BY o.created_at, o.id LIMIT p_limit
  );
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END
$$;
--> statement-breakpoint

-- What Stripe told us of payments, once it was handled (8.2). Stripe still has it.
CREATE FUNCTION forget_payment_messages(p_before timestamptz, p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  gone integer;
BEGIN
  PERFORM check_period_over('paymentMessages', p_before);
  DELETE FROM stripe_events WHERE event_id IN (
    SELECT event_id FROM stripe_events WHERE processed_at < p_before
    ORDER BY processed_at, event_id LIMIT p_limit
  );
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END
$$;
--> statement-breakpoint

-- What somebody downloaded, and when (8.5).
CREATE FUNCTION forget_downloads(p_before timestamptz, p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  gone integer;
BEGIN
  PERFORM check_period_over('downloads', p_before);
  DELETE FROM downloads WHERE id IN (
    SELECT d.id FROM downloads d JOIN entitlements e ON e.id = d.entitlement_id
    WHERE d.created_at < p_before AND (e.order_id IS NULL OR NOT order_is_open(e.order_id))
    ORDER BY d.created_at, d.id LIMIT p_limit
  );
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END
$$;
--> statement-breakpoint

-- Play sessions with their single minutes, of which only the number stays (9.1). `p_limit` licences
-- at a time. Each is held as by whoever counts play for it, so that nothing is added meanwhile, and
-- a minute that is also in a session which stays is counted there and not twice.
CREATE FUNCTION forget_play_sessions(p_before timestamptz, p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  copies uuid[];
  due uuid[];
  gone integer;
BEGIN
  PERFORM check_period_over('playSessions', p_before);
  SELECT array_agg(id) INTO copies FROM (
    SELECT e.id FROM entitlements e
    WHERE (e.order_id IS NULL OR NOT order_is_open(e.order_id)) AND e.id IN (
      SELECT s.entitlement_id FROM play_sessions s
      WHERE s.started_at < p_before
        AND coalesce(s.ended_at, to_timestamp(upper(s.covered) * 60.0), s.started_at) < p_before
    )
    ORDER BY e.id LIMIT p_limit
    FOR NO KEY UPDATE OF e
  ) held;
  SELECT array_agg(s.session_id) INTO due FROM play_sessions s
  WHERE s.entitlement_id = ANY (copies) AND s.started_at < p_before
    AND coalesce(s.ended_at, to_timestamp(upper(s.covered) * 60.0), s.started_at) < p_before;
  UPDATE entitlements e SET earlier_minutes = e.earlier_minutes + (
    SELECT coalesce(sum(upper(run) - lower(run)), 0) FROM unnest((
      SELECT coalesce(range_agg(s.covered) FILTER (WHERE s.session_id = ANY (due)), '{}')
             - coalesce(range_agg(s.covered) FILTER (WHERE s.session_id <> ALL (due)), '{}')
      FROM play_sessions s WHERE s.entitlement_id = e.id
    )) AS run
  ) WHERE e.id = ANY (copies);
  DELETE FROM play_sessions WHERE session_id = ANY (due);
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END
$$;
--> statement-breakpoint

-- What we keep while somebody has a game (9.1), once they have not had it for a while: its devices,
-- licence records, chapters and total playtime. That they had it stays (8.5). A deleted account's
-- went as it was deleted (`forget_player`), but for the total, which goes here at once.
CREATE FUNCTION forget_gone_games(p_before timestamptz, p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  copies uuid[];
  machines uuid[];
BEGIN
  PERFORM check_period_over('goneGames', p_before);
  SELECT array_agg(id) INTO copies FROM (
    SELECT e.id FROM entitlements e
    WHERE e.status = 'revoked' AND (e.order_id IS NULL OR NOT order_is_open(e.order_id))
      AND (e.revoked_at < p_before OR EXISTS (
        SELECT 1 FROM users u WHERE u.id = e.user_id AND u.deleted_at IS NOT NULL
      ))
      AND (e.earlier_minutes > 0
        OR EXISTS (SELECT 1 FROM devices d WHERE d.entitlement_id = e.id)
        OR EXISTS (SELECT 1 FROM licence_tokens t WHERE t.entitlement_id = e.id)
        OR EXISTS (SELECT 1 FROM game_events g WHERE g.entitlement_id = e.id))
    ORDER BY e.revoked_at, e.id LIMIT p_limit
    FOR NO KEY UPDATE OF e
  ) held;
  SELECT array_agg(id) INTO machines FROM devices WHERE entitlement_id = ANY (copies);
  DELETE FROM refresh_tokens WHERE device_id = ANY (machines);
  DELETE FROM device_codes WHERE entitlement_id = ANY (copies);
  DELETE FROM devices WHERE id = ANY (machines);
  DELETE FROM licence_tokens WHERE entitlement_id = ANY (copies);
  DELETE FROM game_events WHERE entitlement_id = ANY (copies);
  UPDATE entitlements SET earlier_minutes = 0 WHERE id = ANY (copies);
  RETURN coalesce(cardinality(copies), 0);
END
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION forget_order_networks(timestamptz, integer),
  forget_order_traces(timestamptz, integer), forget_payment_messages(timestamptz, integer),
  forget_downloads(timestamptz, integer), forget_play_sessions(timestamptz, integer),
  forget_gone_games(timestamptz, integer) TO sp_app;
--> statement-breakpoint
SET LOCAL ROLE sp_migrator;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM sp_definer;

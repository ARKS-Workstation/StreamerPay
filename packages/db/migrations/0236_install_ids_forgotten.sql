-- The install ID goes from the record of the accepted licence agreement too (policy 9.1, 23.2).
-- `terms_acceptances` names the install that asked for it (0073), and neither of the two functions that
-- forget somebody's games touched that. A game that is still installed goes on sending its ID, which could
-- link the old account to a new one. A random one takes its place: the row needs one beside its licence,
-- and two installs of one licence may have accepted the same version.

-- As sp_definer, as in 0101 and 0102.
GRANT UPDATE (install_id) ON terms_acceptances TO sp_definer;
--> statement-breakpoint
GRANT CREATE ON SCHEMA public TO sp_definer;
--> statement-breakpoint
SET LOCAL ROLE sp_definer;
--> statement-breakpoint
-- As in 0191.
CREATE OR REPLACE FUNCTION forget_player(p_user uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  copies uuid[];
  machines uuid[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user AND deleted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'account % is not deleted', p_user USING ERRCODE = 'check_violation';
  END IF;
  SELECT array_agg(id) INTO copies FROM entitlements
  WHERE user_id = p_user AND (order_id IS NULL OR NOT order_is_open(order_id));
  SELECT array_agg(id) INTO machines FROM devices WHERE entitlement_id = ANY (copies);
  DELETE FROM crash_reports r USING devices d
  WHERE d.id = ANY (machines) AND r.install_id = d.install_id AND r.game_id = d.game_id;
  DELETE FROM refresh_tokens WHERE device_id = ANY (machines);
  DELETE FROM device_codes WHERE entitlement_id = ANY (copies);
  DELETE FROM devices WHERE id = ANY (machines);
  DELETE FROM licence_tokens WHERE entitlement_id = ANY (copies);
  DELETE FROM play_sessions WHERE entitlement_id = ANY (copies);
  DELETE FROM game_events WHERE entitlement_id = ANY (copies);
  DELETE FROM downloads WHERE entitlement_id = ANY (copies);
  UPDATE terms_acceptances SET install_id = gen_random_uuid() WHERE entitlement_id = ANY (copies);
  DELETE FROM support_threads
  WHERE buyer_user_id = p_user AND (order_id IS NULL OR NOT order_is_open(order_id));
  DELETE FROM messages m USING orders o
  WHERE o.id = m.order_id AND o.buyer_user_id = p_user AND NOT order_is_open(o.id)
    AND (m.sent_at IS NOT NULL OR m.cancelled_at IS NOT NULL);
END
$$;
--> statement-breakpoint
-- As in 0210. What a copy still holds is looked for as before, so a licence whose devices are gone comes
-- up once and not again.
CREATE OR REPLACE FUNCTION forget_gone_games(p_before timestamptz, p_limit integer) RETURNS integer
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
  UPDATE terms_acceptances SET install_id = gen_random_uuid() WHERE entitlement_id = ANY (copies);
  UPDATE entitlements SET earlier_minutes = 0 WHERE id = ANY (copies);
  RETURN coalesce(cardinality(copies), 0);
END
$$;
--> statement-breakpoint
SET LOCAL ROLE sp_migrator;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM sp_definer;

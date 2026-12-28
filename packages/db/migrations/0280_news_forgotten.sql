-- M2 review: that somebody was told of a new Privacy Policy, or of a game that moves, goes with their
-- account, and with it the email that says so, which has their address (policy 23.2; docs/db.md). It
-- stayed for good. What accounts that were deleted meanwhile have left goes with the daily job
-- (`emptyDeletedAccounts`).

-- As sp_definer, as in 0101 and 0102.
GRANT CREATE ON SCHEMA public TO sp_definer;
--> statement-breakpoint
SET LOCAL ROLE sp_definer;
--> statement-breakpoint
-- As in 0239, and again with what we told them, as in 0203: 0236 had started from 0191 and lost it.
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
  WITH gone AS (
    DELETE FROM crash_reports r USING devices d
    WHERE d.id = ANY (machines) AND r.install_id = d.install_id AND r.game_id = d.game_id
    RETURNING r.log_object_key
  )
  INSERT INTO forgotten_crash_logs (object_key)
  SELECT DISTINCT log_object_key FROM gone WHERE log_object_key IS NOT NULL
  ON CONFLICT DO NOTHING;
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
  DELETE FROM account_news_told WHERE user_id = p_user;
  DELETE FROM messages m USING orders o
  WHERE o.id = m.order_id AND o.buyer_user_id = p_user AND NOT order_is_open(o.id)
    AND (m.sent_at IS NOT NULL OR m.cancelled_at IS NOT NULL);
END
$$;
--> statement-breakpoint
SET LOCAL ROLE sp_migrator;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM sp_definer;

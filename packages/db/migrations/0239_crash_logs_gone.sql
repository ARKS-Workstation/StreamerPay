-- The logs of the crashes that a deleted account reported (policy 9.1, 23.1, 23.2). `forget_player`
-- deletes the reports, and with them the only link from somebody to the files in the `crash-logs`
-- bucket. Those stayed until the bucket's own rule deleted them after 90 days, and the policy
-- promises 30. So it writes down where they are first, which says nothing about anybody. The worker
-- deletes the files, and then these rows (`crash-log-delete`).
CREATE TABLE forgotten_crash_logs (
  object_key text PRIMARY KEY CHECK (object_key <> ''),
  forgotten_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
REVOKE ALL ON forgotten_crash_logs FROM sp_app;
--> statement-breakpoint
GRANT SELECT, DELETE ON forgotten_crash_logs TO sp_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON forgotten_crash_logs TO sp_definer;
--> statement-breakpoint

-- As sp_definer, as in 0101 and 0102.
GRANT CREATE ON SCHEMA public TO sp_definer;
--> statement-breakpoint
SET LOCAL ROLE sp_definer;
--> statement-breakpoint
-- As in 0236.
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
  DELETE FROM messages m USING orders o
  WHERE o.id = m.order_id AND o.buyer_user_id = p_user AND NOT order_is_open(o.id)
    AND (m.sent_at IS NOT NULL OR m.cancelled_at IS NOT NULL);
END
$$;
--> statement-breakpoint
SET LOCAL ROLE sp_migrator;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM sp_definer;

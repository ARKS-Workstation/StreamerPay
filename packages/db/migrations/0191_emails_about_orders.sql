-- M1b.44 and M2.7 together: an email about an order holds its buyer's address. It goes with the account of
-- the buyer, as the emails to a streamer do (policy 23.2). And while an order is open its buyer can be
-- written to, also after they deleted their account, which is what we keep their address for (23.1).

-- An account that was emptied has no address, so nothing about an order can go to it.
CREATE OR REPLACE FUNCTION messages_order_recipient() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM orders o JOIN users u ON u.id = o.buyer_user_id
    WHERE o.id = NEW.order_id AND u.email = NEW.recipient
  ) THEN
    RAISE EXCEPTION 'an email about an order goes to its buyer''s own address'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

-- As sp_definer from here, as in 0101 and 0102.
GRANT CREATE ON SCHEMA public TO sp_definer;
--> statement-breakpoint
SET LOCAL ROLE sp_definer;
--> statement-breakpoint
-- As in 0102, with the emails about orders that are settled. One that still has to go out has the address
-- itself, and is deleted once it was sent or given up.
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

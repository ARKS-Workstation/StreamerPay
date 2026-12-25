-- M2 review: what stands in the way of another order, and which of two payments stands.

-- A buyer has one open order for a game (0002). This says since when an order is so no longer, because
-- it was decided that all of its money goes back. The licence ends at that moment, but Stripe can take
-- days when our balance there is low, and until then its buyer could not buy the game again.
ALTER TABLE orders ADD COLUMN given_back_at timestamptz
  CONSTRAINT orders_given_back CHECK (given_back_at IS NULL OR paid_at IS NOT NULL);
--> statement-breakpoint
GRANT UPDATE (given_back_at) ON orders TO sp_app;
--> statement-breakpoint
UPDATE orders SET given_back_at = now()
WHERE status IN ('paid', 'partially_refunded')
  AND id IN (SELECT order_id FROM entitlements WHERE status = 'revoked' AND stopped IS NULL);
--> statement-breakpoint
DROP INDEX orders_one_open_per_buyer_and_game;
--> statement-breakpoint
CREATE UNIQUE INDEX orders_one_open_per_buyer_and_game ON orders (buyer_user_id, game_id)
  WHERE status IN ('created', 'paid', 'partially_refunded', 'disputed') AND given_back_at IS NULL;
--> statement-breakpoint

-- Of two payments for one game the one that was made first stands (Buyer Terms 7.10, Refund Policy
-- 13.1), also when we hear of it last. The licence that came with the later one then changes over to
-- its order, with the devices and the playtime on it. It never leaves its owner or its game.
GRANT UPDATE (order_id) ON entitlements TO sp_app;
--> statement-breakpoint
CREATE FUNCTION entitlements_earlier_order() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM orders earlier JOIN orders later ON later.id = OLD.order_id
    WHERE earlier.id = NEW.order_id
      AND earlier.buyer_user_id = NEW.user_id AND earlier.game_id = NEW.game_id
      AND earlier.paid_at < later.paid_at AND later.given_back_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'a licence changes over only to an order that its owner had paid earlier'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER entitlements_earlier_order BEFORE UPDATE OF order_id ON entitlements
  FOR EACH ROW WHEN (NEW.order_id IS DISTINCT FROM OLD.order_id)
  EXECUTE FUNCTION entitlements_earlier_order();

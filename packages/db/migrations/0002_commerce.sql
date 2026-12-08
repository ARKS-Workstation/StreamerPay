-- Games and commerce (plan 4.1 Commerce, 4.2 one copy per account per game, 6.3, 6.4; T5, T22, T53).

CREATE TABLE publishers (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  name text NOT NULL UNIQUE CHECK (name <> ''),
  -- The founding group's own games: the group keeps the publisher and platform shares.
  is_group boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint

CREATE TABLE games (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  -- Permanent: links in old videos use it (P13). Display names change with the title column.
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z][a-z0-9-]{1,39}$'),
  title text NOT NULL CHECK (title <> ''),
  -- Mirrors @sp/config (T5, T22); orders use the snapshot taken from config at creation.
  list_price_cents bigint NOT NULL CHECK (list_price_cents > 0),
  refund_window_days integer NOT NULL CHECK (refund_window_days > 0),
  refund_max_play_minutes integer NOT NULL CHECK (refund_max_play_minutes > 0),
  publisher_id uuid NOT NULL REFERENCES publishers (id),
  igdb_id bigint,
  twitch_category_id text,
  status text NOT NULL DEFAULT 'announced' CHECK (status IN ('announced', 'playtest', 'on_sale', 'retired')),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE FUNCTION games_slug_is_permanent() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.slug IS DISTINCT FROM OLD.slug THEN
    RAISE EXCEPTION 'a game slug is permanent' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER games_slug_permanent
  BEFORE UPDATE OF slug ON games
  FOR EACH ROW EXECUTE FUNCTION games_slug_is_permanent();
--> statement-breakpoint
-- The console may change display data; prices and refund limits change only by migration.
REVOKE UPDATE, DELETE ON games, publishers FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (title, igdb_id, twitch_category_id, status) ON games TO sp_app;
--> statement-breakpoint
GRANT UPDATE (name) ON publishers TO sp_app;
--> statement-breakpoint

INSERT INTO publishers (name, is_group) VALUES ('Founding group', true);
--> statement-breakpoint
INSERT INTO games (slug, title, list_price_cents, refund_window_days, refund_max_play_minutes, publisher_id)
SELECT g.slug, g.title, g.price, 14, 120, p.id
FROM (VALUES
  ('horror', 'Horror game', 2999),
  ('cozy', 'Cozy platformer', 999),
  ('szr', 'SZR racing', 1299)
) AS g (slug, title, price)
CROSS JOIN publishers p
WHERE p.is_group;
--> statement-breakpoint

CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  buyer_user_id uuid NOT NULL REFERENCES users (id),
  game_id uuid NOT NULL REFERENCES games (id),
  creator_code_id uuid REFERENCES creator_codes (id),
  code_source text NOT NULL DEFAULT 'none' CHECK (code_source IN ('link', 'typed', 'none')),
  tracking_tag text CHECK (tracking_tag ~ '^[A-Za-z0-9_-]{1,64}$'),
  status text NOT NULL DEFAULT 'created' CHECK (status IN (
    'created', 'paid', 'partially_refunded', 'refunded', 'disputed', 'dispute_lost', 'expired', 'failed'
  )),
  checkout_attempt integer NOT NULL DEFAULT 1 CHECK (checkout_attempt >= 1),
  -- Price, set at creation from the terms snapshot (plan 5.2 steps 1-2).
  list_price_cents bigint NOT NULL CHECK (list_price_cents > 0),
  discount_cents bigint NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  price_cents bigint NOT NULL CHECK (price_cents >= 0),
  -- Stripe amounts and N, added once when the order is paid (plan 5.2 steps 3-5, 6.3).
  tax_cents bigint CHECK (tax_cents >= 0),
  total_cents bigint CHECK (total_cents >= 0),
  fee_cents bigint CHECK (fee_cents >= 0),
  n_cents bigint,
  fee_exchange_rate numeric(20, 10) CHECK (fee_exchange_rate > 0),
  stripe_checkout_session_id text UNIQUE,
  stripe_payment_intent_id text UNIQUE,
  stripe_charge_id text UNIQUE,
  stripe_balance_transaction_id text,
  radar_risk_level text CHECK (radar_risk_level IN ('normal', 'elevated', 'highest', 'not_assessed', 'unknown')),
  -- Self-purchase and fraud signals (plan 13). The IP address is only ever a keyed hash.
  card_fingerprint text,
  ip_hmac text,
  ip_key_version smallint,
  device_id text,
  withdrawal_consent_at timestamptz,
  attribution text CHECK (attribution IN ('credited', 'self_purchase', 'no_code', 'free_copy')),
  -- The terms the order is placed under; never changed (plan 6.3).
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (price_cents = list_price_cents - discount_cents),
  CHECK ((creator_code_id IS NULL) = (code_source = 'none')),
  CHECK (ip_hmac IS NULL OR ip_key_version IS NOT NULL),
  -- Once paid, the order carries what Stripe charged.
  CHECK (
    status IN ('created', 'expired', 'failed')
    OR (paid_at IS NOT NULL AND total_cents IS NOT NULL AND tax_cents IS NOT NULL)
  ),
  CHECK (n_cents IS NULL OR (total_cents IS NOT NULL AND tax_cents IS NOT NULL AND fee_cents IS NOT NULL
    AND n_cents = total_cents - tax_cents - fee_cents))
);
--> statement-breakpoint
-- One copy per account per game (T53, AT-27). Including created orders stops two parallel
-- checkouts from both being paid; a created order expires with its Checkout Session.
CREATE UNIQUE INDEX orders_one_open_per_buyer_and_game ON orders (buyer_user_id, game_id)
  WHERE status IN ('created', 'paid', 'partially_refunded', 'disputed');
--> statement-breakpoint
CREATE INDEX orders_creator_code ON orders (creator_code_id) WHERE creator_code_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX orders_card_fingerprint ON orders (card_fingerprint) WHERE card_fingerprint IS NOT NULL;
--> statement-breakpoint

-- What Stripe charged, and N, are written once and never changed after.
CREATE FUNCTION orders_amounts_written_once() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF (OLD.tax_cents IS NOT NULL AND NEW.tax_cents IS DISTINCT FROM OLD.tax_cents)
    OR (OLD.total_cents IS NOT NULL AND NEW.total_cents IS DISTINCT FROM OLD.total_cents)
    OR (OLD.fee_cents IS NOT NULL AND NEW.fee_cents IS DISTINCT FROM OLD.fee_cents)
    OR (OLD.n_cents IS NOT NULL AND NEW.n_cents IS DISTINCT FROM OLD.n_cents)
    OR (OLD.paid_at IS NOT NULL AND NEW.paid_at IS DISTINCT FROM OLD.paid_at) THEN
    RAISE EXCEPTION 'an order''s charged amounts and N are written once' USING ERRCODE = 'restrict_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER orders_amounts_once
  BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_amounts_written_once();
--> statement-breakpoint
-- The buyer, game, code, price and snapshot are fixed at creation.
REVOKE UPDATE, DELETE ON orders FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (
  status, checkout_attempt, tax_cents, total_cents, fee_cents, n_cents, fee_exchange_rate,
  stripe_checkout_session_id, stripe_payment_intent_id, stripe_charge_id, stripe_balance_transaction_id,
  radar_risk_level, card_fingerprint, ip_hmac, ip_key_version, device_id, withdrawal_consent_at,
  attribution, paid_at
) ON orders TO sp_app;
--> statement-breakpoint

CREATE TABLE entitlements (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id uuid NOT NULL REFERENCES users (id),
  game_id uuid NOT NULL REFERENCES games (id),
  kind text NOT NULL CHECK (kind IN ('purchase', 'creator', 'playtest', 'review')),
  order_id uuid REFERENCES orders (id),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  -- A purchase comes from an order; review, creator and playtest licences have none (plan 6.2).
  CHECK ((kind = 'purchase') = (order_id IS NOT NULL)),
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
);
--> statement-breakpoint
-- One live purchase per account per game (T53, AT-27). A suspended licence (open dispute) counts.
CREATE UNIQUE INDEX entitlements_one_live_purchase ON entitlements (user_id, game_id)
  WHERE kind = 'purchase' AND status IN ('active', 'suspended');
--> statement-breakpoint
CREATE UNIQUE INDEX entitlements_one_per_order ON entitlements (order_id) WHERE order_id IS NOT NULL;
--> statement-breakpoint
REVOKE UPDATE, DELETE ON entitlements FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (status, revoked_at) ON entitlements TO sp_app;
--> statement-breakpoint

CREATE TABLE refunds (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  order_id uuid NOT NULL REFERENCES orders (id),
  stripe_refund_id text UNIQUE,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  tax_cents bigint CHECK (tax_cents >= 0),
  -- external: issued outside the platform, for example in Stripe's dashboard (plan 5.5).
  path text NOT NULL CHECK (path IN ('self_serve', 'review', 'auto_approved', 'external')),
  status text NOT NULL DEFAULT 'requested' CHECK (status IN (
    'requested', 'pending', 'succeeded', 'failed', 'canceled', 'declined'
  )),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX refunds_order ON refunds (order_id);
--> statement-breakpoint
REVOKE DELETE ON refunds FROM sp_app;
--> statement-breakpoint

CREATE TABLE disputes (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  order_id uuid NOT NULL REFERENCES orders (id),
  stripe_dispute_id text NOT NULL UNIQUE,
  -- Stripe's own dispute status, stored as Stripe reports it.
  status text NOT NULL CHECK (status <> ''),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  fee_cents bigint CHECK (fee_cents >= 0),
  evidence_submitted_at timestamptz,
  outcome text CHECK (outcome IN ('won', 'lost')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX disputes_order ON disputes (order_id);
--> statement-breakpoint
REVOKE DELETE ON disputes FROM sp_app;
--> statement-breakpoint

-- Every Stripe webhook event is stored once, by its ID, before any work is done (plan 6.4).
CREATE TABLE stripe_events (
  event_id text PRIMARY KEY CHECK (event_id <> ''),
  type text NOT NULL CHECK (type <> ''),
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON stripe_events FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (processed_at) ON stripe_events TO sp_app;
--> statement-breakpoint

-- Idempotency-Key handling for the game API and other POSTs (plan 8.1).
CREATE TABLE api_idempotency (
  scope text NOT NULL CHECK (scope <> ''),
  key text NOT NULL CHECK (length(key) BETWEEN 1 AND 255),
  request_hash text NOT NULL,
  status_code integer,
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key)
);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON api_idempotency FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (status_code, response) ON api_idempotency TO sp_app;

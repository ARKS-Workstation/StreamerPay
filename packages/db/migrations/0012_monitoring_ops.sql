-- Monitoring, support and ops (plan 4.1 Monitoring, Support, Ops; 3.8; 9.5; 9.7; 10; 13; 14).
-- Only our games' streams and videos are stored; for everything else only live_status (10.6).
-- IP addresses only as keyed hashes with their key version (plan 4).

-- Live or not, per creator and platform: what the "not while live" rule needs (T32, 11.4).
CREATE TABLE live_status (
  creator_id uuid NOT NULL REFERENCES creators (id),
  platform text NOT NULL CHECK (platform IN ('twitch', 'youtube')),
  is_live boolean NOT NULL,
  since timestamptz NOT NULL,
  -- YouTube: maybe live for a while after a notification, until WebSub is confirmed to fire (10.2).
  maybe_live_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (creator_id, platform)
);
--> statement-breakpoint

-- A stream of one of our games on Twitch (10.1).
CREATE TABLE streams (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  creator_id uuid NOT NULL REFERENCES creators (id),
  platform text NOT NULL CHECK (platform = 'twitch'),
  platform_stream_id text NOT NULL CHECK (platform_stream_id <> ''),
  game_id uuid REFERENCES games (id),
  title text,
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  -- Why it counts as ours: category, code or game name in the title, a creator-licence session.
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object'),
  link_status text NOT NULL DEFAULT 'unknown' CHECK (link_status IN ('unknown', 'ok', 'missing', 'fixed')),
  refreshed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (platform, platform_stream_id),
  CHECK (ended_at IS NULL OR ended_at >= started_at)
);
--> statement-breakpoint
CREATE INDEX streams_creator ON streams (creator_id, started_at);
--> statement-breakpoint

-- A video or Short of one of our games on YouTube (10.2, 10.5). Refreshed or deleted on YouTube's
-- schedule (refreshed_at).
CREATE TABLE videos (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  creator_id uuid NOT NULL REFERENCES creators (id),
  platform text NOT NULL CHECK (platform = 'youtube'),
  platform_video_id text NOT NULL CHECK (platform_video_id <> ''),
  game_id uuid REFERENCES games (id),
  title text,
  published_at timestamptz,
  duration_seconds integer CHECK (duration_seconds >= 0),
  is_short boolean NOT NULL DEFAULT false,
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object'),
  link_status text NOT NULL DEFAULT 'unknown' CHECK (link_status IN ('unknown', 'ok', 'missing', 'fixed')),
  refreshed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (platform, platform_video_id)
);
--> statement-breakpoint
CREATE INDEX videos_creator ON videos (creator_id, published_at);
--> statement-breakpoint

-- Visits through a code link (10.3, 13). Raw rows are deleted after 90 days (P20).
CREATE TABLE visits (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  code_id uuid NOT NULL REFERENCES creator_codes (id),
  tracking_tag text CHECK (tracking_tag ~ '^[A-Za-z0-9_-]{1,64}$'),
  game_id uuid REFERENCES games (id),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  ip_hmac text CHECK (ip_hmac ~ '^[0-9a-f]{64}$'),
  key_version smallint CHECK (key_version >= 1),
  -- The first-party device ID, hashed.
  device_hash text CHECK (device_hash ~ '^[0-9a-f]{64}$'),
  browser_family text CHECK (browser_family ~ '^[a-z_]{1,32}$'),
  CHECK ((ip_hmac IS NULL) = (key_version IS NULL))
);
--> statement-breakpoint
CREATE INDEX visits_code ON visits (code_id, occurred_at);
--> statement-breakpoint

-- Chat-bot command hits per code, command and minute (9.8).
CREATE TABLE command_hits (
  code_id uuid NOT NULL REFERENCES creator_codes (id),
  command text NOT NULL CHECK (command IN ('game', 'code', 'earn')),
  minute timestamptz NOT NULL CHECK (minute = date_trunc('minute', minute)),
  count integer NOT NULL CHECK (count >= 1),
  -- Seen from the bot's own request headers or IP range, not just a URL fetch.
  verified boolean NOT NULL,
  PRIMARY KEY (code_id, command, minute)
);
--> statement-breakpoint

-- Notify-me sign-ups (9.5): double opt-in; the first confirmed sign-up for an email and game keeps
-- the credit.
CREATE TABLE notify_signups (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  game_id uuid NOT NULL REFERENCES games (id),
  email_normalized text NOT NULL CHECK (email_normalized = lower(email_normalized) AND email_normalized LIKE '%_@_%'),
  creator_code_id uuid REFERENCES creator_codes (id),
  -- The confirmation link's token, hashed.
  confirm_token_hash text NOT NULL UNIQUE CHECK (confirm_token_hash ~ '^[0-9a-f]{64}$'),
  confirmed_at timestamptz,
  unsubscribed_at timestamptz,
  ip_hmac text CHECK (ip_hmac ~ '^[0-9a-f]{64}$'),
  ip_key_version smallint CHECK (ip_key_version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((ip_hmac IS NULL) = (ip_key_version IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX notify_signups_one_confirmed ON notify_signups (game_id, email_normalized)
  WHERE confirmed_at IS NOT NULL;
--> statement-breakpoint
CREATE INDEX notify_signups_code ON notify_signups (creator_code_id) WHERE confirmed_at IS NOT NULL;
--> statement-breakpoint
-- A confirmed sign-up keeps its game, address, credit and confirmation time.
CREATE FUNCTION notify_signups_fixed() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.confirmed_at IS NOT NULL AND (NEW.game_id <> OLD.game_id OR NEW.email_normalized <> OLD.email_normalized
      OR NEW.creator_code_id IS DISTINCT FROM OLD.creator_code_id OR NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at) THEN
    RAISE EXCEPTION 'a confirmed sign-up keeps its game, address, credit and confirmation' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER notify_signups_fixed BEFORE UPDATE ON notify_signups
  FOR EACH ROW EXECUTE FUNCTION notify_signups_fixed();
--> statement-breakpoint

-- The OBS overlay's URL token, stored only hashed (9.7); one live token per creator.
CREATE TABLE overlay_tokens (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  creator_id uuid NOT NULL REFERENCES creators (id),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
--> statement-breakpoint
CREATE UNIQUE INDEX overlay_tokens_one_live ON overlay_tokens (creator_id) WHERE revoked_at IS NULL;
--> statement-breakpoint

-- Buyer support conversations (14.1): the assistant answers first; the rest reaches a founder.
CREATE TABLE support_threads (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  buyer_user_id uuid NOT NULL REFERENCES users (id),
  order_id uuid REFERENCES orders (id),
  -- [{ "from": "buyer" | "assistant" | "founder", "at": ..., "text": ... }]
  messages jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(messages) = 'array'),
  answered_by text CHECK (answered_by IN ('assistant', 'founder')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'escalated', 'closed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX support_threads_buyer ON support_threads (buyer_user_id);
--> statement-breakpoint

-- Kill switches (3.8). A switch that is on lets its feature run; an owner turns it off in the
-- console, and the console writes the audit log.
CREATE TABLE runtime_switches (
  name text PRIMARY KEY CHECK (name ~ '^[a-z_]+(:[a-z0-9_]+)?$'),
  is_on boolean NOT NULL DEFAULT true,
  changed_by uuid REFERENCES users (id),
  changed_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
INSERT INTO runtime_switches (name)
SELECT unnest(ARRAY['lead_waves', 'agent_nudges', 'overlay_alerts', 'payout_drafting'])
UNION ALL
SELECT 'checkout:' || slug FROM games;
--> statement-breakpoint
-- The set of switches comes from migrations; the application only flips them.
REVOKE INSERT, DELETE ON runtime_switches FROM sp_app;
--> statement-breakpoint
REVOKE UPDATE ON runtime_switches FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (is_on, changed_by, changed_at) ON runtime_switches TO sp_app;
--> statement-breakpoint

-- The founder queue (14.2, P36): everything that needs a person, with its evidence and the rule's
-- safe default for time-critical items.
CREATE TABLE founder_queue_items (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  kind text NOT NULL CHECK (kind IN (
    'fraud_flag', 'review_refund', 'reply', 'reconciliation', 'partial_refund', 'support', 'identity_check',
    'invariant', 'alert'
  )),
  -- What it is about: '<kind>:<id>', as in audit_log.
  subject text NOT NULL CHECK (subject ~ '^[a-z_]+:.+$'),
  evidence jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(evidence) = 'object'),
  default_action text CHECK (default_action <> ''),
  -- When the default applies if no founder has decided.
  default_at timestamptz,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'defaulted')),
  resolution text CHECK (resolution <> ''),
  resolved_by uuid REFERENCES users (id),
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((default_action IS NULL) = (default_at IS NULL)),
  CHECK ((status = 'open') = (resolved_at IS NULL)),
  CHECK ((status = 'resolved') = (resolved_by IS NOT NULL)),
  CHECK (status = 'open' OR resolution IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX founder_queue_items_open ON founder_queue_items (created_at) WHERE status = 'open';
--> statement-breakpoint
CREATE INDEX founder_queue_items_subject ON founder_queue_items (subject);
--> statement-breakpoint
REVOKE DELETE ON founder_queue_items FROM sp_app;
--> statement-breakpoint

-- Where a user's own devices and IP addresses were seen on their dashboard (13): the self-purchase
-- and referral checks compare buyers against these within 30 days, under either IP key version.
CREATE TABLE account_sightings (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id uuid NOT NULL REFERENCES users (id),
  kind text NOT NULL CHECK (kind IN ('device', 'ip')),
  value_hash text NOT NULL CHECK (value_hash ~ '^[0-9a-f]{64}$'),
  -- The HMAC key version for IP hashes.
  key_version smallint CHECK (key_version >= 1),
  seen_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'ip') = (key_version IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX account_sightings_value ON account_sightings (kind, value_hash, seen_at);
--> statement-breakpoint
CREATE INDEX account_sightings_user ON account_sightings (user_id, seen_at);

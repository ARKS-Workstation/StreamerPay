-- What we ask YouTube to tell us (plan 10.2): one WebSub subscription for each streamer's channel, to
-- the feed of its uploads. The rows are our list, as eventsub_subscriptions is for Twitch: the worker
-- asks the hub for the wanted ones, again at half of each lease, and to end the others. The hub lists
-- its subscriptions to nobody, so what it told our callback is all we know of them.
CREATE TABLE websub_subscriptions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  -- Whose channel it watches, and that channel's ID.
  creator_id uuid NOT NULL REFERENCES creators (id),
  channel_id text NOT NULL UNIQUE CHECK (channel_id ~ '^UC[A-Za-z0-9_-]{22}$'),
  -- The end of the address the hub calls. Anyone who knew it could have the hub end or change the
  -- subscription, so it is random, and never logged.
  callback_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  wanted boolean NOT NULL DEFAULT true,
  -- When the hub last checked our callback for it, and until when it delivers.
  confirmed_at timestamptz,
  lease_until timestamptz,
  -- A fingerprint of the callback and secret it was last asked with. When those change, it is asked
  -- for again.
  settings text CHECK (settings ~ '^[0-9a-f]{16}$'),
  -- Since when it has been due without the hub confirming it: half of its lease from now, for one
  -- the hub has just confirmed.
  waiting_since timestamptz NOT NULL DEFAULT now(),
  -- Tries since the hub last confirmed it, when the next is due, and what went wrong.
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text CHECK (char_length(last_error) <= 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((confirmed_at IS NULL) = (lease_until IS NULL)),
  CHECK (lease_until > confirmed_at)
);
--> statement-breakpoint
CREATE INDEX websub_subscriptions_creator ON websub_subscriptions (creator_id);
--> statement-breakpoint
CREATE INDEX websub_subscriptions_due ON websub_subscriptions (next_attempt_at);
--> statement-breakpoint
-- Which channel a subscription is for, and where the hub calls, never changes. Whose channel it is
-- may: its owner can close an account and open another.
REVOKE UPDATE ON websub_subscriptions FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (creator_id, wanted, confirmed_at, lease_until, settings, waiting_since, attempts,
  next_attempt_at, last_error) ON websub_subscriptions TO sp_app;
--> statement-breakpoint
-- The channels proved before now. From here on, proving a channel puts it on the list itself.
INSERT INTO websub_subscriptions (creator_id, channel_id)
SELECT ch.creator_id, ch.platform_channel_id
FROM channels ch
JOIN creators c ON c.id = ch.creator_id AND c.status <> 'closed'
WHERE ch.platform = 'youtube' AND ch.platform_channel_id ~ '^UC[A-Za-z0-9_-]{22}$';

-- What we ask Twitch's EventSub to tell us (plan 10.1): three subscriptions for each streamer's
-- channel, and one for our application that says who has revoked it. The rows are our list: the
-- worker keeps the wanted ones at Twitch, and deletes the others there and then here. A message
-- that no wanted row asked for is not ours to act on (10.6).
CREATE TABLE eventsub_subscriptions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  type text NOT NULL CHECK (type IN (
    'stream.online', 'stream.offline', 'channel.update', 'user.authorization.revoke'
  )),
  -- Whose channel it watches, and that channel's ID; neither for the application's own.
  creator_id uuid REFERENCES creators (id),
  twitch_user_id text CHECK (twitch_user_id ~ '^[0-9]{1,20}$'),
  wanted boolean NOT NULL DEFAULT true,
  -- Twitch's ID for it, once made there.
  twitch_id text UNIQUE CHECK (twitch_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- When Twitch checked our callback for it; it delivers from then on.
  confirmed_at timestamptz,
  -- A fingerprint of the callback, secret and versions it was made with. When those change, the
  -- subscription is made again.
  settings text CHECK (settings ~ '^[0-9a-f]{16}$'),
  -- Since when it has been wanted without delivering.
  waiting_since timestamptz NOT NULL DEFAULT now(),
  -- Tries since it last delivered, when the next is due, and what went wrong.
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text CHECK (char_length(last_error) <= 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (type, twitch_user_id),
  CHECK ((creator_id IS NULL) = (type = 'user.authorization.revoke')),
  CHECK ((creator_id IS NULL) = (twitch_user_id IS NULL)),
  CHECK (confirmed_at IS NULL OR twitch_id IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX eventsub_subscriptions_creator ON eventsub_subscriptions (creator_id);
--> statement-breakpoint
-- What is left to do at Twitch.
CREATE INDEX eventsub_subscriptions_due ON eventsub_subscriptions (next_attempt_at)
  WHERE confirmed_at IS NULL OR NOT wanted;
--> statement-breakpoint
-- Which channel a subscription is for never changes.
REVOKE UPDATE ON eventsub_subscriptions FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (wanted, twitch_id, confirmed_at, settings, waiting_since, attempts, next_attempt_at,
  last_error) ON eventsub_subscriptions TO sp_app;
--> statement-breakpoint

-- Data minimisation (10.6): the application may empty an event's payload, only as it marks the
-- event processed or after, and never change it to anything else. The row stays without it, so a
-- replay of the message is still recognised.
GRANT UPDATE (payload) ON provider_events TO sp_app;
--> statement-breakpoint
CREATE FUNCTION provider_events_payload_only_emptied() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.payload IS DISTINCT FROM OLD.payload
      AND (NEW.payload <> '{}'::jsonb OR NEW.processed_at IS NULL) THEN
    RAISE EXCEPTION 'a payload is only ever emptied, once its event is processed'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER provider_events_payload_only_emptied BEFORE UPDATE OF payload ON provider_events
  FOR EACH ROW EXECUTE FUNCTION provider_events_payload_only_emptied();

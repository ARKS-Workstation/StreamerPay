-- The tier of new streamers (M1b.28, plan 9.2, P14). Everyone signs up as limited, and a job then
-- asks Twitch or YouTube how old their channel is and when it last published something. The
-- question is part of every new channel, by its default, so a sign-up neither waits for the answer
-- nor can forget to ask. The channels there are now are asked about as well.
ALTER TABLE channels
  -- When it is next asked; null once the answer is known.
  ADD COLUMN tier_due_at timestamptz DEFAULT now(),
  -- Since when the platform has not answered; null while it does.
  ADD COLUMN tier_waiting_since timestamptz,
  ADD CONSTRAINT channels_tier_waiting CHECK (tier_waiting_since IS NULL OR tier_due_at IS NOT NULL);
--> statement-breakpoint
CREATE INDEX channels_tier_due ON channels (platform, tier_due_at) WHERE tier_due_at IS NOT NULL;

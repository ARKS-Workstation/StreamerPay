-- The Twitch login of a proved channel (plan 9.9): the name its public address is written with,
-- `twitch.tv/<login>`. A streamer's page links to their channel, and nothing else we keep says
-- where a Twitch channel is: its display name may be in another script, and its ID is in no
-- address. YouTube addresses take the channel's ID, so a YouTube channel has none. A sign-in
-- writes it and refreshes it, as it does the name and picture beside it.
ALTER TABLE channels ADD COLUMN login text;
--> statement-breakpoint
ALTER TABLE channels ADD CONSTRAINT channels_login
  CHECK (login IS NULL OR (platform = 'twitch' AND login ~ '^[a-z0-9_]{1,25}$'));

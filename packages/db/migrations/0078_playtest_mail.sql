-- Telling people of a playtest (plan 11.2 E3, T31, T36; docs/db.md "Telling people of a playtest"). A
-- founder has us do it once a build is out: creators who have a copy get an invitation, and leads who
-- have had E1 and E2 get E3.

-- Since when we tell people of the playtest that a game is in. A new playtest starts without it.
ALTER TABLE games
  ADD COLUMN playtest_told_at timestamptz,
  ADD CONSTRAINT games_playtest_told
    CHECK (playtest_told_at IS NULL OR playtest_ends_at IS NOT NULL);
--> statement-breakpoint
GRANT UPDATE (playtest_told_at) ON games TO sp_app;
--> statement-breakpoint
-- Which game's playtest an email was about. One to a creator is about their copy, and `ends_at` is
-- the end that it named: once that moves, they hear of it (Game Licence 10.6). E3 names no day, since
-- a lead gets no fourth email that could put it right.
CREATE TABLE playtest_mails (
  message_id uuid PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
  game_id uuid NOT NULL REFERENCES games (id),
  entitlement_id uuid REFERENCES entitlements (id),
  ends_at timestamptz,
  CHECK ((entitlement_id IS NULL) = (ends_at IS NULL))
);
--> statement-breakpoint
CREATE INDEX playtest_mails_copy ON playtest_mails (entitlement_id) WHERE entitlement_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX playtest_mails_game ON playtest_mails (game_id);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON playtest_mails FROM sp_app;
--> statement-breakpoint
-- 'overtaken': what it would have said was no longer so when its turn came.
ALTER TABLE messages DROP CONSTRAINT messages_cancel_reason_check;
--> statement-breakpoint
ALTER TABLE messages ADD CONSTRAINT messages_cancel_reason_check CHECK (cancel_reason IN (
  'streamer_action', 'unsubscribed', 'opted_out', 'bounce', 'complaint', 'manual', 'nudge_gap',
  'refused', 'not_a_streamer', 'refused_maybe_sent', 'send_failed', 'paused', 'switched_off',
  'account_not_open', 'maybe_sent', 'overtaken'
));
--> statement-breakpoint
-- The first drafts of E3 and of the invitation, as in @sp/emails (playtest-drafts.ts), which a test
-- keeps equal to these rows. Until a founder approves one of a step, none of it goes out (11.6).
INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
SELECT 'e3_playtest', 1, E'Play {{game}} before it’s out',
  E'The playtest is open, and streamers get the build free.',
  E'Hi,\n\n{{game}} is in playtest. That’s an early build that streamers get before anyone can buy it.\n\nSign in with the Twitch or YouTube account you stream from. If your channel is at least a month old and active, the build will be in your library. It’s free, and you can stream it.\n\nYou get your own code too. Once the game is out, you get {{creator_share}} of each sale after sales tax and card fees made with your code.\n\nThis is our last email unless you sign in or write back.'
WHERE NOT EXISTS (SELECT 1 FROM message_variants WHERE step = 'e3_playtest');
--> statement-breakpoint
INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
SELECT 'playtest_invite', 1, E'The {{game}} playtest is open',
  E'Your build is in your library.',
  E'Your playtest build is in your library. Play it, stream it, and reply to this email when something breaks. It works until {{playtest_end}}, when the playtest ends.'
WHERE NOT EXISTS (SELECT 1 FROM message_variants WHERE step = 'playtest_invite');

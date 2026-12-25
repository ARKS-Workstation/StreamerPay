-- Putting a game on sale, and telling people of it (plan 9.5, 11.2 E3, 15 Launch gate; docs/db.md
-- "Putting a game on sale"). A founder does it in the console. From then on the worker sends one email
-- to each confirmed notify-me sign-up, and E3 to leads who have had E1 and E2.

-- When a founder put a game on sale, and over how many hours its launch emails are spread. It happens
-- once: a game that comes back later is no launch.
ALTER TABLE games
  ADD COLUMN launched_at timestamptz,
  ADD COLUMN launch_mail_hours smallint CHECK (launch_mail_hours BETWEEN 1 AND 168),
  ADD CONSTRAINT games_launch CHECK (
    (launched_at IS NULL) = (launch_mail_hours IS NULL)
    AND (launched_at IS NULL OR status IN ('on_sale', 'retired'))
  );
--> statement-breakpoint
GRANT UPDATE (launched_at, launch_mail_hours) ON games TO sp_app;
--> statement-breakpoint
CREATE FUNCTION games_launch_once() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'a game goes on sale once' USING ERRCODE = 'restrict_violation';
END
$$;
--> statement-breakpoint
CREATE TRIGGER games_launch_once BEFORE UPDATE OF launched_at, launch_mail_hours ON games
  FOR EACH ROW WHEN (
    OLD.launched_at IS NOT NULL
    AND (NEW.launched_at IS DISTINCT FROM OLD.launched_at
         OR NEW.launch_mail_hours IS DISTINCT FROM OLD.launch_mail_hours)
  )
  EXECUTE FUNCTION games_launch_once();
--> statement-breakpoint
-- Which game a lead's E3 was about when that was a launch. An email to a notify-me sign-up says it by
-- the sign-up.
CREATE TABLE launch_mails (
  message_id uuid PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
  game_id uuid NOT NULL REFERENCES games (id)
);
--> statement-breakpoint
CREATE INDEX launch_mails_game ON launch_mails (game_id);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON launch_mails FROM sp_app;
--> statement-breakpoint
-- The first drafts, as in @sp/emails (launch-drafts.ts), which a test keeps equal to these rows. Until
-- a founder approves one of a step, none of it goes out (11.6).
INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
SELECT 'launch_code', 1, E'{{game}} is out', E'You asked us to tell you.',
  E'{{game}} is on sale now, and this is the one email you asked us for. Code {{code}} takes {{code_discount}} off the price. The streamer behind the code earns a commission when you buy with it.'
WHERE NOT EXISTS (SELECT 1 FROM message_variants WHERE step = 'launch_code');
--> statement-breakpoint
INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
SELECT 'launch', 1, E'{{game}} is out', E'You asked us to tell you.',
  E'{{game}} is on sale now, and this is the one email you asked us for. If you have a streamer’s code, it takes {{code_discount}} off the price.'
WHERE NOT EXISTS (SELECT 1 FROM message_variants WHERE step = 'launch');
--> statement-breakpoint
INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
SELECT 'e3_launch', 1, E'{{game}} is out',
  E'Viewers can buy it with your code now.',
  E'Hi,\n\n{{game}} is on sale now. Viewers who buy it with a streamer’s code pay {{code_discount}} less, and the streamer gets {{creator_share}} of each sale after sales tax and card fees.\n\nSign in with the Twitch or YouTube account you stream from, and you get your own code. If your channel is at least a month old and active, you also get a copy of the game to stream, for free.\n\nThis is our last email unless you sign in or write back.'
WHERE NOT EXISTS (SELECT 1 FROM message_variants WHERE step = 'e3_launch');

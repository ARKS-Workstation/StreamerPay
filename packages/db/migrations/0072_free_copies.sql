-- Free copies of the games (plan 4.1 entitlements, 9.2, T36, P14; docs/db.md "Free copies"): a
-- creator's own copy of each game, a playtest copy while a game's playtest runs, and the review
-- copies a founder gives. A person has one of each kind for a game at a time, however many ask at
-- once. A copy that ended keeps its row.
CREATE UNIQUE INDEX entitlements_one_live_free_copy ON entitlements (user_id, game_id, kind)
  WHERE kind <> 'purchase' AND status <> 'revoked';
--> statement-breakpoint
-- What a person has or had of a game: for the rules, and for each approval on /activate.
CREATE INDEX entitlements_person ON entitlements (user_id, game_id);
--> statement-breakpoint
-- A playtest ends, and creators are told when (Game Licence 10.6). After it, this is when it did.
ALTER TABLE games
  ADD COLUMN playtest_ends_at timestamptz,
  ADD CONSTRAINT games_playtest_ends CHECK (status <> 'playtest' OR playtest_ends_at IS NOT NULL);
--> statement-breakpoint
GRANT UPDATE (playtest_ends_at) ON games TO sp_app;
--> statement-breakpoint
-- Playtest builds go only to full-tier creators with a verified channel (plan 9.2, P14), whatever
-- makes the copy. The creator is held until the copy is there, so the tier cannot change between.
CREATE FUNCTION playtest_copy_gate() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM creators c
  WHERE c.user_id = NEW.user_id AND c.tier = 'full' AND c.status IN ('active', 'paused')
    AND EXISTS (SELECT FROM channels ch WHERE ch.creator_id = c.id)
  FOR SHARE OF c;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a playtest copy is for a full-tier creator with a verified channel'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER entitlements_playtest_gate BEFORE INSERT OR UPDATE OF status ON entitlements
  FOR EACH ROW WHEN (NEW.kind = 'playtest' AND NEW.status = 'active')
  EXECUTE FUNCTION playtest_copy_gate();

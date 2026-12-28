-- Last review: when there was last a sign that the game of a stream is being played (plan 9.8, 9.11, 10.1;
-- `stream-game.ts`). `refreshed_at` was that and the time of the last look at once. By the last look a late
-- message is told from a newer one, so it cannot stand still when the game is left. Null while the game of
-- a stream is only a guess by its title.
ALTER TABLE streams ADD COLUMN game_seen_at timestamptz;
--> statement-breakpoint
UPDATE streams SET game_seen_at = refreshed_at WHERE game_id IS NOT NULL;

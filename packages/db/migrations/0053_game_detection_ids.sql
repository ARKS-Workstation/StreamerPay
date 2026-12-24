-- Whose streams are whose (plan 10.1): each game's category on Twitch and its entry on IGDB, which
-- the category is made from. Two games with one category would both claim its streams.
ALTER TABLE games
  ADD CONSTRAINT games_igdb_id_check CHECK (igdb_id > 0),
  ADD CONSTRAINT games_twitch_category_id_check CHECK (twitch_category_id ~ '^[0-9]{1,20}$');
--> statement-breakpoint
-- Partial, so that no foreign key can use them, and changing an ID never waits for a checkout that
-- holds the game's row, nor holds one up.
CREATE UNIQUE INDEX games_igdb_id ON games (igdb_id) WHERE igdb_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX games_twitch_category_id ON games (twitch_category_id)
  WHERE twitch_category_id IS NOT NULL;

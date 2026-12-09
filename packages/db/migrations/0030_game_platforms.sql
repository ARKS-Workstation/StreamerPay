-- The platforms each game ships on (T6: mostly Windows; the Unity and Godot games also on Mac),
-- shown as platform marks on store cards and game pages (design 7.2 Game card). Display data, so
-- the console may change it.
ALTER TABLE games
  ADD COLUMN platforms text[] NOT NULL DEFAULT ARRAY['windows']::text[]
  CHECK (
    cardinality(platforms) BETWEEN 1 AND 2
    AND platforms <@ ARRAY['windows', 'mac']::text[]
    AND array_position(platforms, NULL) IS NULL
    AND (cardinality(platforms) = 1 OR platforms[1] <> platforms[2])
  );
--> statement-breakpoint
GRANT UPDATE (platforms) ON games TO sp_app;

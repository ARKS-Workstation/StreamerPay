-- The platforms each game ships on (T6: mostly Windows; the Unity and Godot games also on Mac),
-- shown as platform marks on store cards and game pages (design 7.2 Game card). Display data, so
-- the console may change it. One of three values, so no repeat or odd array can slip in.
ALTER TABLE games
  ADD COLUMN platforms text[] NOT NULL DEFAULT ARRAY['windows']::text[]
  CHECK (
    platforms IN (ARRAY['windows']::text[], ARRAY['mac']::text[], ARRAY['windows', 'mac']::text[])
  );
--> statement-breakpoint
GRANT UPDATE (platforms) ON games TO sp_app;

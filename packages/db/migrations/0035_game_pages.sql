-- What a game's page shows beside its name and price (plan 9.1 P13, 14.1; design 3.6, 7.2, 7.3).
-- The words below are what the owners have said about each game (T1, T5 to T7) and nothing more; the real
-- store text, art, trailers and requirements replace them before launch (M1a.40, LG.11), by an
-- admin's script. The application only reads them.
ALTER TABLE games
  -- One line under the title.
  ADD COLUMN pitch text NOT NULL DEFAULT ''
    CHECK (length(pitch) <= 160 AND pitch !~ '[\r\n]'),
  -- Tags in the game's own colour.
  ADD COLUMN genres text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(genres) <= 4 AND array_position(genres, NULL) IS NULL
      AND array_position(genres, '') IS NULL),
  -- A few short feature lines.
  ADD COLUMN features text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(features) <= 6 AND array_position(features, NULL) IS NULL
      AND array_position(features, '') IS NULL),
  -- What the content notice says ("Content notice: horror themes"); empty means no notice.
  ADD COLUMN content_descriptors text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(content_descriptors) <= 8 AND array_position(content_descriptors, NULL) IS NULL
      AND array_position(content_descriptors, '') IS NULL),
  -- Who made it, as the last line of the page says it.
  ADD COLUMN credit text NOT NULL DEFAULT 'Made and sold by one small studio.'
    CHECK (credit <> ''),
  -- A horror game's page always carries a content notice (plan 14.1).
  ADD CONSTRAINT games_horror_notice
    CHECK (NOT (genres @> ARRAY['Horror']) OR cardinality(content_descriptors) > 0);
--> statement-breakpoint
UPDATE games AS g
SET pitch = v.pitch, genres = v.genres, content_descriptors = v.descriptors,
  features = ARRAY[
    'No launcher to install: the game is all you download.',
    'Buy it once and download it again whenever you like.',
    'The game tells you when a new version is out.'
  ]
FROM (VALUES
  ('horror', 'A horror game of about 20 hours, made to be played as a series.',
    ARRAY['Horror'], ARRAY['horror themes']),
  ('cozy', 'A cozy platformer of about 6 to 8 hours.', ARRAY['Cozy', 'Platformer'], ARRAY[]::text[]),
  ('szr', 'A racing game of about 6 to 8 hours.', ARRAY['Racing'], ARRAY[]::text[])
) AS v (slug, pitch, genres, descriptors)
WHERE g.slug = v.slug;
--> statement-breakpoint

-- What a computer needs to run it, a row per platform and level. A field stays null until the game's
-- team has said it, and the page says it is still to come.
CREATE TABLE game_requirements (
  game_id uuid NOT NULL REFERENCES games (id),
  platform text NOT NULL CHECK (platform IN ('windows', 'mac')),
  level text NOT NULL CHECK (level IN ('minimum', 'recommended')),
  os text NOT NULL CHECK (os <> ''),
  processor text CHECK (processor <> ''),
  memory text CHECK (memory <> ''),
  graphics text CHECK (graphics <> ''),
  storage text CHECK (storage <> ''),
  PRIMARY KEY (game_id, platform, level)
);
--> statement-breakpoint
INSERT INTO game_requirements (game_id, platform, level, os)
SELECT id, 'windows', 'minimum', 'Windows' FROM games;
--> statement-breakpoint

-- A game's pictures and trailer: files in the public `assets` bucket (plan 3.1), by their key there.
-- None yet (M1a.40): the page and the store card draw a quiet placeholder.
CREATE TABLE game_media (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  game_id uuid NOT NULL REFERENCES games (id),
  kind text NOT NULL CHECK (kind IN ('key_art', 'capsule', 'screenshot', 'trailer')),
  -- The order of the screenshots; the other kinds have one file each.
  position smallint NOT NULL DEFAULT 1 CHECK (position BETWEEN 1 AND 10),
  file text NOT NULL CHECK (file ~ '^games/[a-z0-9][a-z0-9/_.-]*[a-z0-9]$' AND file !~ '//|\.\.'),
  -- What the picture shows, for people who cannot see it (design 11).
  alt text NOT NULL CHECK (alt <> ''),
  -- A trailer always has a still to show before it plays, and captions (design 11).
  poster text CHECK (poster ~ '^games/[a-z0-9][a-z0-9/_.-]*[a-z0-9]$' AND poster !~ '//|\.\.'),
  captions text CHECK (captions ~ '^games/[a-z0-9][a-z0-9/_.-]*\.vtt$' AND captions !~ '//|\.\.'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (game_id, kind, position),
  CHECK (kind = 'screenshot' OR position = 1),
  CHECK ((kind = 'trailer') = (poster IS NOT NULL)),
  CHECK ((kind = 'trailer') = (captions IS NOT NULL))
);
--> statement-breakpoint
REVOKE INSERT, UPDATE, DELETE ON game_requirements, game_media FROM sp_app;

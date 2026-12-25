-- M1b.39: the new versions of the Creator Terms that a founder announced (Creator Terms 29.2, 29.3,
-- 29.5). Every creator who agreed to an earlier one is told once in these words, by email and on
-- their dashboard (`account_notices`, key 'terms:<version>'). It is our record of what we said and
-- when, so nothing in it changes: a correction is a new version.
CREATE TABLE terms_announcements (
  -- As the text on the site says it.
  version text PRIMARY KEY CHECK (version ~ '^[A-Za-z0-9_.-]{1,50}$'),
  -- From this day, in UTC, it applies to whoever has not agreed to it.
  starts_on date NOT NULL,
  -- `usual` after 30 days, `lower_rate` after 90; sooner when it only helps them or the law says so.
  rule text NOT NULL CHECK (rule IN ('usual', 'lower_rate', 'better_for_you', 'law')),
  subject text NOT NULL CHECK (subject <> '' AND subject !~ '[\r\n]' AND char_length(subject) <= 200),
  -- Plain text; an empty line starts a paragraph.
  body text NOT NULL CHECK (body <> '' AND char_length(body) <= 20000),
  announced_by uuid NOT NULL REFERENCES users (id),
  announced_at timestamptz NOT NULL,
  -- Whole days between the two, whatever the hour.
  CHECK (
    starts_on - (announced_at AT TIME ZONE 'UTC')::date >
    CASE rule WHEN 'usual' THEN 30 WHEN 'lower_rate' THEN 90 ELSE -1 END
  )
);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON terms_announcements FROM sp_app;

-- What founders took off streamers' own pages, `/c/<handle>`, after somebody reported it (Creator
-- Terms 24.5): the whole page, its picture, or one video. It stays off until a founder puts it
-- back, so a picture that changes at Twitch, or a video that is deleted here and detected again,
-- does not come back by itself.
CREATE TABLE page_takedowns (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  creator_id uuid NOT NULL REFERENCES creators (id),
  part text NOT NULL CHECK (part IN ('page', 'picture', 'video')),
  -- The video, for a video.
  platform_video_id text CHECK (platform_video_id <> ''),
  -- Why, in words the streamer reads on their dashboard.
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500 AND reason !~ '[[:cntrl:]]'),
  taken_down_by uuid NOT NULL REFERENCES users (id),
  taken_down_at timestamptz NOT NULL,
  put_back_by uuid REFERENCES users (id),
  put_back_at timestamptz,
  CONSTRAINT page_takedowns_video CHECK ((part = 'video') = (platform_video_id IS NOT NULL)),
  CONSTRAINT page_takedowns_put_back CHECK (
    (put_back_at IS NULL) = (put_back_by IS NULL) AND put_back_at >= taken_down_at)
);
--> statement-breakpoint
-- Something is taken down once at a time, however many founders press at once.
CREATE UNIQUE INDEX page_takedowns_one ON page_takedowns (creator_id, part, platform_video_id)
  NULLS NOT DISTINCT WHERE put_back_at IS NULL;
--> statement-breakpoint
-- The application takes down and puts back. What was decided, and why, stays as it was written.
REVOKE INSERT, UPDATE, DELETE ON page_takedowns FROM sp_app;
--> statement-breakpoint
GRANT
  INSERT (creator_id, part, platform_video_id, reason, taken_down_by, taken_down_at),
  UPDATE (put_back_by, put_back_at)
ON page_takedowns TO sp_app;

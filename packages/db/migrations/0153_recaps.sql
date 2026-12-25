-- M4.6, M4.7: the recap an hour after a stream, or once a video is found (plan 9.10, T42, P31).

-- That there is one, since when, and which email told of it. What it says is counted each time it is
-- read, so a sale that is refunded, or comes later, is right in it.
CREATE TABLE recaps (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  creator_id uuid NOT NULL REFERENCES creators (id),
  stream_id uuid UNIQUE REFERENCES streams (id) ON DELETE CASCADE,
  video_id uuid UNIQUE REFERENCES videos (id) ON DELETE CASCADE,
  made_at timestamptz NOT NULL,
  -- Until when an email may still tell of it. Null once that is settled, either way.
  mail_until timestamptz,
  -- One email may tell of several.
  message_id uuid REFERENCES messages (id) ON DELETE SET NULL,
  CONSTRAINT recaps_of_one CHECK (num_nonnulls(stream_id, video_id) = 1),
  CONSTRAINT recaps_mail_settled CHECK (message_id IS NULL OR mail_until IS NULL)
);
--> statement-breakpoint
CREATE INDEX recaps_creator ON recaps (creator_id, made_at);
--> statement-breakpoint
CREATE INDEX recaps_message ON recaps (message_id) WHERE message_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX recaps_to_mail ON recaps (creator_id) WHERE mail_until IS NOT NULL;

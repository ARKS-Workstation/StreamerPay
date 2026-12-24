-- Twitch stream detection (plan 10.1, 10.6, T43).

-- What a game is called in stream titles, for the founders to say (M1b.17). Its display title may
-- still be a working one, and "Horror game" stands in many titles that are not about ours.
ALTER TABLE games
  ADD COLUMN stream_names text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(stream_names) <= 10 AND array_position(stream_names, NULL) IS NULL
      AND array_position(stream_names, '') IS NULL);
--> statement-breakpoint
GRANT UPDATE (stream_names) ON games TO sp_app;
--> statement-breakpoint

-- The channel a stream was on: one streamer can have two.
ALTER TABLE streams
  ADD COLUMN platform_channel_id text NOT NULL CHECK (platform_channel_id <> '');
--> statement-breakpoint
-- A channel's streams that have not ended: one, or two around a restart.
CREATE INDEX streams_open ON streams (platform_channel_id) WHERE ended_at IS NULL;
--> statement-breakpoint

-- What is to be done after a stream of ours has ended: the activation check (10.3) at once, the
-- recap 60 minutes later (9.10, P31). Written with the stream's end, and taken by the job that
-- does it.
CREATE TABLE stream_followups (
  stream_id uuid NOT NULL REFERENCES streams (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('activation_check', 'recap')),
  due_at timestamptz NOT NULL,
  done_at timestamptz,
  PRIMARY KEY (stream_id, kind)
);
--> statement-breakpoint
CREATE INDEX stream_followups_due ON stream_followups (kind, due_at) WHERE done_at IS NULL;
--> statement-breakpoint
-- They go with their stream, never on their own.
REVOKE UPDATE, DELETE ON stream_followups FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (due_at, done_at) ON stream_followups TO sp_app;

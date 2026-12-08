-- The worker's heartbeat (plan 3.8): a job writes the time every minute, and the uptime check and
-- the alerts watchdog (M0.28) read how old it is.
CREATE TABLE worker_heartbeats (
  worker text PRIMARY KEY CHECK (worker ~ '^[a-z0-9_-]{1,64}$'),
  beat_at timestamptz NOT NULL
);
--> statement-breakpoint
REVOKE DELETE ON worker_heartbeats FROM sp_app;

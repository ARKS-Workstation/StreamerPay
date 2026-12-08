-- Rate limiting (plan 3.10): one counter per bucket and fixed window. A bucket names the route, the
-- scope (ip or account) and a keyed hash of the subject, never a raw IP or address. Old windows are
-- deleted hourly by the worker.
CREATE TABLE rate_limit_hits (
  bucket text NOT NULL CHECK (bucket ~ '^[a-z0-9_.]+:(ip|account):[0-9a-f]{64}$'),
  window_start timestamptz NOT NULL,
  count integer NOT NULL CHECK (count >= 1),
  PRIMARY KEY (bucket, window_start)
);
--> statement-breakpoint
CREATE INDEX rate_limit_hits_window ON rate_limit_hits (window_start);

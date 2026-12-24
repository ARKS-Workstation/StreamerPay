-- Answers kept for repeated game API requests (plan 8.1, 4.2, AT-10). An answer can hold a licence
-- or refresh token, and the database keeps those only as hashes or IDs (8.3). So an answer is kept
-- sealed: AES-256-GCM under SEALING_KEYS, which are never in the database, bound to its own scope
-- and key. No release has used the old clear-text column.
ALTER TABLE api_idempotency
  DROP COLUMN response,
  -- A 12-byte nonce and a 16-byte tag around at least one byte.
  ADD COLUMN response_sealed bytea CHECK (octet_length(response_sealed) >= 29),
  ADD COLUMN key_version smallint CHECK (key_version >= 1),
  ADD CONSTRAINT api_idempotency_answer_whole CHECK (
    (status_code IS NULL) = (response_sealed IS NULL) AND (status_code IS NULL) = (key_version IS NULL)
  ),
  -- Only a successful answer is kept, so a request that failed can be repeated with its key.
  ADD CONSTRAINT api_idempotency_success CHECK (status_code BETWEEN 200 AND 299);
--> statement-breakpoint

-- The first answer is the only one: it is recorded once, and what was asked never changes.
CREATE FUNCTION api_idempotency_answer_once() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.status_code IS NOT NULL
     OR (NEW.scope, NEW.key, NEW.request_hash, NEW.created_at)
        IS DISTINCT FROM (OLD.scope, OLD.key, OLD.request_hash, OLD.created_at) THEN
    RAISE EXCEPTION 'the answer to a repeated request is recorded once' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER api_idempotency_answer_once BEFORE UPDATE ON api_idempotency
  FOR EACH ROW EXECUTE FUNCTION api_idempotency_answer_once();
--> statement-breakpoint

-- Deleted once a repeat is no longer expected (the worker, hourly), or in the same transaction when
-- the request turns out to be refused.
CREATE INDEX api_idempotency_created ON api_idempotency (created_at);
--> statement-breakpoint
GRANT UPDATE (response_sealed, key_version) ON api_idempotency TO sp_app;
--> statement-breakpoint
GRANT DELETE ON api_idempotency TO sp_app;

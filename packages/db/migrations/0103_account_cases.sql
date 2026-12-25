-- What founders do about a streamer's account (M1b.38a; plan 14.2; Creator Terms 3.7, 4.8, 4.10, 27.5 to
-- 27.14, 30.1, 30.7 and 30.10): the cases about it, their notes, and closing it. `account-cases.ts`
-- in @sp/db and in @sp/domain say who decides what, and by when.

-- One problem with somebody's account: what they were asked to fix, the suspension with its review,
-- an announced closing, and how it ended. A case begins with any of the three. When a period begins
-- is read from the notice that told them, since it depends on whether that arrived (34.8).
CREATE TABLE account_cases (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  creator_id uuid NOT NULL REFERENCES creators (id),
  opened_at timestamptz NOT NULL,
  -- What they were asked to fix, as they read it, and the notice that asked (27.5).
  problem text CHECK (problem <> '' AND char_length(problem) <= 5000),
  warning_id uuid UNIQUE REFERENCES account_notices (id),
  -- Why the account is suspended, what that is based on (27.6) and who decided it, since somebody
  -- else should look at an objection (28.2). `facts_withheld`: they were told only that there are
  -- details we keep back (27.8).
  suspended_at timestamptz,
  suspended_by uuid REFERENCES users (id),
  suspended_for text CHECK (suspended_for IN ('not_fixed', 'fraud', 'law', 'age')),
  facts text CHECK (facts <> '' AND char_length(facts) <= 5000),
  facts_withheld boolean NOT NULL DEFAULT false,
  -- Whom its review waits for, and when they were last told so (27.12 (b)).
  waiting_for text CHECK (waiting_for IN ('streamer', 'bank', 'card_processor', 'authority')),
  told_at timestamptz,
  -- When the review was finished and the problem confirmed: their payouts go on, and the account
  -- stays suspended (27.10, 27.13). For somebody too young: when a parent agreed (3.7 (b)). And what
  -- it found, or what the parent sent.
  reviewed_at timestamptz,
  finding text CHECK (finding <> '' AND char_length(finding) <= 5000),
  -- Why the account will be closed, and the notice that said so 30 days ahead (30.10 (a) and (c)).
  closing_for text CHECK (closing_for IN ('program_ends', 'law', 'bank', 'card_processor', 'not_fixed')),
  closing_id uuid UNIQUE REFERENCES account_notices (id),
  -- When a founder last did something about it, or looked at it: once a week at least (27.3).
  looked_at timestamptz NOT NULL,
  ended_at timestamptz,
  outcome text CHECK (outcome IN ('fixed', 'dropped', 'lifted', 'closed')),
  CONSTRAINT account_cases_about CHECK (num_nonnulls(warning_id, suspended_at, closing_id) > 0),
  CONSTRAINT account_cases_warning CHECK ((problem IS NULL) = (warning_id IS NULL)),
  CONSTRAINT account_cases_suspension CHECK (
    num_nonnulls(suspended_at, suspended_by, suspended_for, facts) IN (0, 4)
    AND (suspended_at IS NOT NULL OR (told_at IS NULL AND reviewed_at IS NULL AND NOT facts_withheld))
    AND (waiting_for IS NULL) = (told_at IS NULL)
    AND (finding IS NULL OR reviewed_at IS NOT NULL)),
  -- An account closes because they did not fix what they were suspended for, which its review has
  -- confirmed (30.10 (c)), or for a reason that has nothing to do with a suspension (30.10 (a)).
  CONSTRAINT account_cases_closing CHECK (
    (closing_for IS NULL) = (closing_id IS NULL)
    AND (closing_for IS NULL OR (closing_for = 'not_fixed') = (suspended_at IS NOT NULL))
    AND (closing_for IS DISTINCT FROM 'not_fixed'
         OR (suspended_for = 'not_fixed' AND reviewed_at IS NOT NULL))),
  CONSTRAINT account_cases_ended CHECK ((ended_at IS NULL) = (outcome IS NULL))
);
--> statement-breakpoint
CREATE INDEX account_cases_creator ON account_cases (creator_id, opened_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX account_cases_ended_at ON account_cases (ended_at) WHERE ended_at IS NOT NULL;
--> statement-breakpoint
-- An account is suspended once at a time, and closes once.
CREATE UNIQUE INDEX account_cases_one_suspension ON account_cases (creator_id)
  WHERE ended_at IS NULL AND suspended_at IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX account_cases_one_closing ON account_cases (creator_id)
  WHERE ended_at IS NULL AND closing_id IS NOT NULL;
--> statement-breakpoint
REVOKE UPDATE, DELETE ON account_cases FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (suspended_at, suspended_by, suspended_for, facts, facts_withheld, waiting_for, told_at,
  reviewed_at, finding, closing_for, closing_id, looked_at, ended_at, outcome) ON account_cases TO sp_app;
--> statement-breakpoint

-- What was decided stays as it was decided, and a case that has ended does not change any more. A
-- closing can be called off, and announced again.
CREATE FUNCTION account_cases_decided_once() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.ended_at IS NOT NULL
      OR (OLD.suspended_at IS NOT NULL AND
          (NEW.suspended_at, NEW.suspended_by, NEW.suspended_for, NEW.facts, NEW.facts_withheld)
          IS DISTINCT FROM
          (OLD.suspended_at, OLD.suspended_by, OLD.suspended_for, OLD.facts, OLD.facts_withheld))
      OR (OLD.reviewed_at IS NOT NULL
          AND (NEW.reviewed_at, NEW.finding) IS DISTINCT FROM (OLD.reviewed_at, OLD.finding))
      OR (OLD.closing_id IS NOT NULL AND NEW.closing_id IS NOT NULL
          AND (NEW.closing_for, NEW.closing_id) IS DISTINCT FROM (OLD.closing_for, OLD.closing_id))
  THEN
    RAISE EXCEPTION 'what was decided about an account stays as it was' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER account_cases_decided_once BEFORE UPDATE ON account_cases
  FOR EACH ROW EXECUTE FUNCTION account_cases_decided_once();
--> statement-breakpoint

-- What founders write down about a streamer for each other (policy 7.1). It goes with the account.
CREATE TABLE creator_notes (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  creator_id uuid NOT NULL REFERENCES creators (id),
  body text NOT NULL CHECK (body <> '' AND char_length(body) <= 2000),
  written_by uuid NOT NULL REFERENCES users (id),
  written_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE INDEX creator_notes_creator ON creator_notes (creator_id, written_at DESC, id DESC);
--> statement-breakpoint
REVOKE UPDATE ON creator_notes FROM sp_app;
--> statement-breakpoint

-- Notices about how a case goes on, and about a sign-in that a founder changed (4.8, 4.10). The cases
-- that wait for a founder come up in their queue. Both rules grow by what is new, as they stand, since
-- others add to them too.
DO $$
DECLARE
  rule text;
  added record;
BEGIN
  FOR added IN
    SELECT * FROM (VALUES
      ('account_notices', 'account_notices_kind_check', 'review'),
      ('account_notices', 'account_notices_kind_check', 'sign_in'),
      ('founder_queue_items', 'founder_queue_items_kind_check', 'account_case')
    ) AS v (of_table, of_rule, new_kind)
  LOOP
    SELECT pg_get_expr(conbin, conrelid) INTO STRICT rule FROM pg_constraint
    WHERE conname = added.of_rule AND conrelid = added.of_table::regclass;
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', added.of_table, added.of_rule);
    EXECUTE format(
      'ALTER TABLE %I ADD CONSTRAINT %I CHECK ((%s) OR kind = %L)',
      added.of_table, added.of_rule, rule, added.new_kind
    );
  END LOOP;
END
$$;
--> statement-breakpoint

-- We close accounts too, and then its owner comes back only once a founder lets them (30.7).
ALTER TABLE creator_closures
  DROP CONSTRAINT creator_closures_cause_check,
  ADD CONSTRAINT creator_closures_cause_check CHECK (cause IN (
    'unfinished', 'asked', 'program_ends', 'law', 'bank', 'card_processor', 'not_fixed', 'serious_case'
  )),
  ADD COLUMN may_return_at timestamptz,
  ADD CONSTRAINT creator_closures_may_return
    CHECK (may_return_at IS NULL OR cause NOT IN ('unfinished', 'asked')),
  DROP CONSTRAINT creator_closures_reopened,
  ADD CONSTRAINT creator_closures_reopened CHECK (
    (reopened_at IS NULL) = (closed_user_id IS NULL) AND reopened_at >= closed_at
    AND (reopened_at IS NULL OR cause = 'asked' OR may_return_at IS NOT NULL)
  );
--> statement-breakpoint
-- The review behind a suspension goes on after the account was closed, and can find nothing wrong.
GRANT UPDATE (suspended, may_return_at) ON creator_closures TO sp_app;
--> statement-breakpoint

-- As in 0101, with the cases.
CREATE OR REPLACE FUNCTION retention_days(p_what text) RETURNS integer
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE p_what
    WHEN 'sightings' THEN 90
    WHEN 'unconfirmedSignups' THEN 30
    WHEN 'launchSignups' THEN 90
    WHEN 'signupNetworks' THEN 90
    WHEN 'leads' THEN 365
    WHEN 'replies' THEN 365
    WHEN 'notices' THEN 90
    WHEN 'queueItems' THEN 730
    WHEN 'accountCases' THEN 730
    WHEN 'closedCounts' THEN 730
  END
$$;
--> statement-breakpoint
GRANT SELECT, DELETE ON account_cases TO sp_definer;
--> statement-breakpoint

-- As sp_definer from here, as in 0101.
GRANT CREATE ON SCHEMA public TO sp_definer;
--> statement-breakpoint
SET LOCAL ROLE sp_definer;
--> statement-breakpoint

-- Cases that ended (policy 20.8). What we told the streamer stays with their account (7.8), and the
-- log keeps who decided what.
CREATE FUNCTION forget_account_cases(p_before timestamptz, p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  gone integer;
BEGIN
  PERFORM check_period_over('accountCases', p_before);
  DELETE FROM account_cases WHERE id IN (
    SELECT id FROM account_cases WHERE ended_at < p_before ORDER BY ended_at, id LIMIT p_limit
  );
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION forget_account_cases(timestamptz, integer) TO sp_app;
--> statement-breakpoint

-- As in 0102, and also for an account that we closed, once a founder lets its owner come back.
CREATE OR REPLACE FUNCTION reopen_closed_creator(p_creator uuid, p_user uuid, p_at timestamptz) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  closure record;
  now_is text;
BEGIN
  SELECT x.id, x.closed_at, x.suspended, c.user_id INTO closure
  FROM creators c JOIN creator_closures x ON x.creator_id = c.id
  WHERE c.id = p_creator AND c.status = 'closed' AND x.reopened_at IS NULL
    AND (x.cause = 'asked' OR x.may_return_at IS NOT NULL);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the owner of account % cannot come back to it', p_creator
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'account % is deleted', p_user USING ERRCODE = 'check_violation';
  END IF;
  now_is := CASE WHEN closure.suspended THEN 'suspended' ELSE 'active' END;
  UPDATE creators SET user_id = p_user, status = now_is WHERE id = p_creator;
  UPDATE creator_closures
  SET reopened_at = greatest(p_at, closure.closed_at), closed_user_id = closure.user_id
  WHERE id = closure.id;
  RETURN now_is;
END
$$;
--> statement-breakpoint
SET LOCAL ROLE sp_migrator;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM sp_definer;

-- M2.29: the AI support assistant (plan 14.1, T66). A conversation with it is a support thread like
-- any other (0200), so a hand-over carries on in it. What each question led to and what it cost is
-- kept beside it: the limits are counted here, and not in the memory of one server.
CREATE TABLE assistant_questions (
  message_id uuid PRIMARY KEY REFERENCES support_messages (id) ON DELETE CASCADE,
  thread_id uuid NOT NULL REFERENCES support_threads (id) ON DELETE CASCADE,
  asked_at timestamptz NOT NULL,
  -- Null while it is being answered. One that stays so was left behind by a server that stopped.
  outcome text CHECK (outcome IN ('answered', 'handed_over')),
  -- Why a person answers.
  reason text CHECK (reason IN (
    'person', 'not_covered', 'unsure', 'upset', 'law', 'safety', 'child', 'security',
    'limit', 'no_answer', 'unchecked'
  )),
  answer_id uuid UNIQUE REFERENCES support_messages (id) ON DELETE CASCADE,
  -- The help sections and the page of our own that the answer led to, to show it again.
  sections text[] NOT NULL DEFAULT '{}' CHECK (cardinality(sections) <= 3),
  flow text CHECK (flow ~ '^[a-z_]{1,32}$'),
  requests smallint NOT NULL DEFAULT 0 CHECK (requests >= 0),
  -- In millionths of a cent. While it is being answered, what an answer costs at the most.
  cost_microcents bigint NOT NULL CHECK (cost_microcents >= 0),
  ended_at timestamptz,
  CHECK ((outcome IS NULL) = (ended_at IS NULL)),
  CHECK ((outcome IS NOT DISTINCT FROM 'handed_over') = (reason IS NOT NULL)),
  CHECK ((outcome IS NOT DISTINCT FROM 'answered') = (answer_id IS NOT NULL)),
  CHECK (outcome IS NOT DISTINCT FROM 'answered' OR (flow IS NULL AND cardinality(sections) = 0))
);
--> statement-breakpoint
CREATE INDEX assistant_questions_asked ON assistant_questions (asked_at);
--> statement-breakpoint
CREATE INDEX assistant_questions_thread ON assistant_questions (thread_id);
--> statement-breakpoint
-- What was asked and when stays. Rows go with their thread.
REVOKE UPDATE, DELETE ON assistant_questions FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (outcome, reason, answer_id, sections, flow, requests, cost_microcents, ended_at)
  ON assistant_questions TO sp_app;
--> statement-breakpoint

-- A founder can stop it at any moment; the support form then opens in its place.
INSERT INTO runtime_switches (name) VALUES ('assistant');

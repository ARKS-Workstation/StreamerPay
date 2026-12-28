-- M2 review: what the answers of the AI assistant have cost (plan 14.1, T66), and nobody they were for.
-- The questions go with the account of whoever asked them (0201, policy 23.2), and the sum that stops the
-- assistant for a day went with them: by deleting the account and coming back somebody could ask on
-- for ever, and no founder would have heard of it.
CREATE TABLE assistant_costs (
  -- The question's message, which may be gone.
  question_id uuid PRIMARY KEY,
  asked_at timestamptz NOT NULL,
  -- As in assistant_questions, which has it too: that is what counts for one person.
  cost_microcents bigint NOT NULL CHECK (cost_microcents >= 0)
);
--> statement-breakpoint
CREATE INDEX assistant_costs_asked ON assistant_costs (asked_at);
--> statement-breakpoint
REVOKE UPDATE ON assistant_costs FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (cost_microcents) ON assistant_costs TO sp_app;
--> statement-breakpoint
INSERT INTO assistant_costs (question_id, asked_at, cost_microcents)
SELECT message_id, asked_at, cost_microcents FROM assistant_questions
WHERE asked_at > now() - interval '2 days';

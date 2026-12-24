-- What code does about a reply (plan 11.3 step 5).

-- When nothing more is due on a reply. Until then something is: Claude's answer, what follows from
-- its category, or a founder's decision, and the sequence sends its lead nothing. A founder's
-- category (human_label) leaves it null, so the worker does what goes with that category.
ALTER TABLE inbound_replies ADD COLUMN settled_at timestamptz;
--> statement-breakpoint
CREATE INDEX inbound_replies_unsettled ON inbound_replies (lead_id) WHERE settled_at IS NULL;
--> statement-breakpoint
GRANT UPDATE (settled_at) ON inbound_replies TO sp_app;
--> statement-breakpoint

-- The replies of a day from people we do not know, who share one limit.
CREATE INDEX inbound_replies_strangers ON inbound_replies (received_at)
  WHERE lead_id IS NULL AND creator_id IS NULL;
--> statement-breakpoint

-- An answer to someone who wrote to us. It is not one of the sequence's three emails (T31), which
-- end with their reply, and it goes only to the lead or the creator who wrote.
ALTER TABLE messages DROP CONSTRAINT messages_kind_check;
--> statement-breakpoint
ALTER TABLE messages ADD CONSTRAINT messages_kind_check
  CHECK (kind IN ('sequence', 'nudge', 'service', 'recap', 'launch', 'reply'));
--> statement-breakpoint
ALTER TABLE messages DROP CONSTRAINT messages_check2;
--> statement-breakpoint
ALTER TABLE messages ADD CONSTRAINT messages_check2 CHECK (
  kind IN ('sequence', 'launch', 'reply') OR creator_id IS NOT NULL
  OR (kind = 'service' AND notify_signup_id IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE messages ADD CONSTRAINT messages_reply_to
  CHECK (kind <> 'reply' OR num_nonnulls(lead_id, creator_id) = 1);
--> statement-breakpoint

-- The first draft of the answer to someone who wants in (`REPLY_SIGN_IN_DRAFT` in @sp/emails), for
-- a founder to approve or rewrite, as E1 and E2 are.
INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
SELECT 'reply_sign_in', 1, E'Here’s how to get your code',
  E'It takes about a minute, and it’s free.',
  E'Hi,\n\nThanks for writing back. Sign in with the Twitch or YouTube account you stream from, and your code and links are ready in about a minute.\n\nPlay one of our games on stream with your code, and you get {{creator_share}} of each sale after sales tax and card fees.\n\nQuestions? Reply to this email.'
WHERE NOT EXISTS (SELECT 1 FROM message_variants WHERE step = 'reply_sign_in');

-- Answers to questions (M1b.7, plan 11.3, P22): the founders' answer bank, the drafts the model
-- writes from it, and the answers the founders send. None of this sends anything by itself: an
-- answer goes out only with a founder's decision on its queue item, to which the last trigger here
-- holds every such message.

-- What the model may draft an answer from. A founder approves each entry, and an approved one never
-- changes: new wording is a new draft, which takes its place when it is approved.
CREATE TABLE answer_bank (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  topic text NOT NULL CHECK (topic IN (
    'earnings', 'payouts', 'joining', 'games', 'code_and_links', 'referrals', 'account',
    'company', 'privacy'
  )),
  -- The question it answers, and the answer, with a slot for every figure (11.5).
  question text NOT NULL CHECK (char_length(question) BETWEEN 1 AND 200),
  answer text NOT NULL CHECK (char_length(answer) BETWEEN 1 AND 2000),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'retired')),
  -- The approved answer whose place it takes.
  replaces uuid REFERENCES answer_bank (id),
  approved_by uuid REFERENCES users (id),
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (replaces <> id),
  CHECK ((approved_by IS NULL) = (approved_at IS NULL)),
  -- A draft that is thrown away is retired without ever having been approved.
  CHECK (status = 'retired' OR (status = 'approved') = (approved_by IS NOT NULL))
);
--> statement-breakpoint
-- One new wording at a time for an answer in use.
CREATE UNIQUE INDEX answer_bank_one_replacement ON answer_bank (replaces) WHERE status = 'draft';
--> statement-breakpoint
REVOKE INSERT, UPDATE, DELETE ON answer_bank FROM sp_app;
--> statement-breakpoint
GRANT INSERT (id, topic, question, answer, replaces, created_at) ON answer_bank TO sp_app;
--> statement-breakpoint
GRANT UPDATE (topic, question, answer, status, approved_by, approved_at) ON answer_bank TO sp_app;
--> statement-breakpoint
CREATE FUNCTION answer_bank_frozen() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  -- Draft, then approved, then retired; a draft may also be retired. Never back.
  IF OLD.status = 'retired' OR (OLD.status = 'approved' AND NEW.status = 'draft') THEN
    RAISE EXCEPTION 'an answer goes from draft to approved to retired, never back' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'approved' AND (NEW.topic <> OLD.topic OR NEW.question <> OLD.question
      OR NEW.answer <> OLD.answer OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
      OR NEW.approved_at IS DISTINCT FROM OLD.approved_at) THEN
    RAISE EXCEPTION 'an approved answer is fixed; write a new draft' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.status = 'approved' AND OLD.status = 'draft' AND NOT EXISTS (
      SELECT 1 FROM founders f JOIN users u ON u.id = f.user_id
      WHERE f.user_id = NEW.approved_by AND u.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'only a founder approves an answer' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER answer_bank_frozen BEFORE UPDATE ON answer_bank
  FOR EACH ROW EXECUTE FUNCTION answer_bank_frozen();
--> statement-breakpoint

-- The model's draft of an answer to a reply that asks a question, for a founder to edit and send.
-- `waiting` until the job has one, or knows that there is none and why.
CREATE TABLE reply_drafts (
  reply_id uuid PRIMARY KEY REFERENCES inbound_replies (id) ON DELETE CASCADE,
  outcome text NOT NULL DEFAULT 'waiting' CHECK (outcome IN (
    'waiting', 'drafted', 'not_covered', 'rejected', 'refused', 'cut_off', 'unreadable',
    'no_answers', 'unavailable', 'not_needed'
  )),
  -- What the model wrote, sealed by the application, since it repeats what the person said
  -- (AES-256-GCM: a 12-byte nonce and a 16-byte tag around at least one byte).
  body_encrypted bytea CHECK (octet_length(body_encrypted) >= 29),
  body_key_version smallint CHECK (body_key_version >= 1),
  -- The entries of the bank it drafted from.
  answer_ids uuid[] NOT NULL DEFAULT '{}',
  model text,
  asked_at timestamptz NOT NULL,
  finished_at timestamptz,
  CHECK ((outcome = 'waiting') = (finished_at IS NULL)),
  CHECK ((body_encrypted IS NULL) = (body_key_version IS NULL)),
  CHECK ((outcome IN ('drafted', 'not_covered', 'rejected')) = (body_encrypted IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX reply_drafts_unfinished ON reply_drafts (asked_at)
  WHERE outcome IN ('waiting', 'no_answers');
--> statement-breakpoint
REVOKE INSERT, UPDATE, DELETE ON reply_drafts FROM sp_app;
--> statement-breakpoint
GRANT INSERT (reply_id, asked_at) ON reply_drafts TO sp_app;
--> statement-breakpoint
GRANT UPDATE (outcome, body_encrypted, body_key_version, answer_ids, model, asked_at, finished_at)
  ON reply_drafts TO sp_app;
--> statement-breakpoint

-- The answer a founder sent: the words as they went out, sealed, and the message that carries them.
-- One per reply, and never changed.
CREATE TABLE reply_answers (
  reply_id uuid PRIMARY KEY REFERENCES inbound_replies (id) ON DELETE CASCADE,
  queue_item_id uuid NOT NULL UNIQUE REFERENCES founder_queue_items (id),
  message_id uuid NOT NULL UNIQUE REFERENCES messages (id),
  body_encrypted bytea NOT NULL CHECK (octet_length(body_encrypted) >= 29),
  body_key_version smallint NOT NULL CHECK (body_key_version >= 1),
  -- The letters 0027 allows, in every locale.
  signature text NOT NULL
    CHECK (signature ~ '^[A-Za-zÀ-ÖØ-öø-ž][A-Za-zÀ-ÖØ-öø-ž .''-]{0,39}$'),
  sent_by uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE INDEX reply_answers_founder ON reply_answers (sent_by, created_at DESC);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON reply_answers FROM sp_app;
--> statement-breakpoint

-- P22: nothing answers a question by itself. A `reply` message is either in wording that a founder
-- approved (a variant), or a founder's own answer: by COMMIT it has its `reply_answers` row, whose
-- queue item that same founder decided with "Send answer", and it goes to whoever wrote the reply:
-- a creator where they wrote from, a lead at the address they gave us (messages_sequence_recipient),
-- which may be the same mailbox spelled another way. 0060 has made sure that the decision was a
-- live founder's, and that it is in the audit log.
CREATE FUNCTION messages_answer_by_founder() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
      SELECT 1 FROM reply_answers a
      JOIN inbound_replies r ON r.id = a.reply_id
      LEFT JOIN leads l ON l.id = r.lead_id
      JOIN founder_queue_items q ON q.id = a.queue_item_id
      WHERE a.message_id = NEW.id
        AND q.kind = 'reply' AND q.status = 'resolved' AND q.resolution = 'answer'
        AND q.resolved_by = a.sent_by
        AND q.subject IN ('inbound_reply:' || r.id::text, 'inbound_question:' || r.id::text)
        AND NEW.recipient = coalesce(l.email, r.sender)
        AND NEW.lead_id IS NOT DISTINCT FROM r.lead_id
        AND NEW.creator_id IS NOT DISTINCT FROM r.creator_id) THEN
    RAISE EXCEPTION 'an answer goes out only when a founder sends it' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER messages_answer_by_founder
  AFTER INSERT OR UPDATE OF kind, recipient, lead_id, creator_id, variant_id ON messages
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.kind = 'reply' AND NEW.variant_id IS NULL)
  EXECUTE FUNCTION messages_answer_by_founder();
--> statement-breakpoint

-- The first drafts of the bank (`ANSWER_DRAFTS` in @sp/emails, which a test keeps equal to these
-- rows). The model sees none of them until a founder has approved it. They are a microsecond apart,
-- so that they stay in this order wherever the bank is read.
INSERT INTO answer_bank (topic, question, answer, created_at)
SELECT topic, question, answer, now() + place * interval '1 microsecond'
FROM (VALUES
  (1, 'earnings', E'How much do I earn?',
   E'You get {{creator_share}} of each sale after sales tax and card fees. On our horror game that’s about {{per_sale.horror}} a copy. The code on the paid order decides who earns.'),
  (2, 'earnings', E'What is the launch boost?',
   E'Your first {{boost_sales}} cleared sales, each from a different buyer, pay {{boost_share}} of each sale after sales tax and card fees. We add the extra when a sale clears. After that, every sale pays {{creator_share}}.'),
  (3, 'payouts', E'When do I get paid?',
   E'Your first payout goes out with a monthly batch once you have {{first_payout_min}} from sales that are at least {{first_payout_min_age_days}} days old, from {{first_payout_min_buyers}} or more different buyers, and your bank details are saved. After that we pay you every month in which your cleared balance is at least {{payout_min}}. A smaller balance rolls over to the next month and never expires.'),
  (4, 'payouts', E'How do you pay, and what does it cost me?',
   E'By bank transfer, in US dollars. We pay our bank’s fee for sending it; your own bank may charge you for receiving it.\n\nYour dashboard asks for your bank details once you have a sale waiting. We never ask for them by email or chat.'),
  (5, 'payouts', E'What about taxes?',
   E'We are the seller of the games, so we charge and pay the sales tax on them. What you earn is yours to report: you pay your own taxes on it where you live. An accountant there can tell you how.'),
  (6, 'joining', E'How do I join, and what does it cost?',
   E'Joining is free. Sign in with the Twitch or YouTube account you stream from, and your code and links are ready in about a minute. There’s no application, no sales target, and you never have to buy anything.'),
  (7, 'joining', E'Who can join, and how big does my channel have to be?',
   E'Any adult who runs a Twitch or YouTube channel of their own. There’s no minimum for followers or views: small and large channels earn the same share of each sale.'),
  (8, 'games', E'Which games are they, and what do they cost?',
   E'A horror game that takes a series of streams to finish, a cozy platformer and a racing game, all for PC. Your code works on every one of them.\n\nThe horror game costs {{price.horror}}, or {{price_with_code.horror}} with a creator’s code. The prices of the others aren’t final yet.'),
  (9, 'games', E'When do the games come out?',
   E'We don’t have a date to promise yet. You can join now: your viewers can sign up through your link to hear when a game is out, and each of them is credited to you. When it launches, we email them your link with your code on it.'),
  (10, 'code_and_links', E'How do my code and my link work?',
   E'Your code takes {{code_discount}} off the price for your viewers, on every one of our games. Your link puts the code on the order for them, so nobody has to type it.\n\nThe code on the paid order decides who earns. A click or a visit without your code on the order counts for nobody. Your code never expires.'),
  (11, 'referrals', E'What do I get for inviting another streamer?',
   E'You get {{referral_share}} of each sale made with their code, after sales tax and card fees, for as long as you both stay with us. It comes out of our part and never out of what they earn. We pay nothing for a sign-up by itself.\n\nYour invite link opens once you’ve been live with your own link.'),
  (12, 'account', E'I can’t sign in. What do I do?',
   E'Sign in with the same Twitch or YouTube account you used to join. With Twitch, your email address has to be verified there, which you can check in your Twitch settings.\n\nIf it still doesn’t work, reply with what you see on the screen, and we’ll look into it.'),
  (13, 'company', E'Who are you, and is this real?',
   E'We make games, and StreamerPay is our own store for them. Streamers earn a share of the sales their code brings in. Our company’s name and postal address are at the bottom of this email.\n\nJoining is free, you never have to buy anything, and we never ask for a password or for bank details by email.'),
  (14, 'privacy', E'Where did you get my address?',
   E'You filled in our form for streamers, which said: “We will reach out to you with a prospect of revenue from your streams.” We don’t buy lists, and we don’t email people whose address someone else gave us. If you’d rather not hear from us, say so and we stop.')
) AS seed (place, topic, question, answer);

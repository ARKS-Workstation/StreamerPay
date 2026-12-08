-- M1a.15: what a Note needs beyond a subject and a body (plan 11.6, design 10.1, 10.2), and the
-- first drafts of E1 and E2 (plan 11.2, P21, P25).
--
-- A variant now also holds its preheader (one sentence that adds to the subject) and the first
-- name of the founder who signs it. A draft may lack both; a variant is approved only with both,
-- and once approved they are as fixed as its wording. The E1 and E2 drafts are written in
-- @sp/emails (lead-drafts.ts), which a test keeps equal to these rows; a founder approves or
-- rewrites them in the console (M1a.16, M1a.17) before anything is sent.
ALTER TABLE message_variants ADD COLUMN preheader_template text CHECK (preheader_template <> '');
--> statement-breakpoint
ALTER TABLE message_variants ADD COLUMN signature text
  CHECK (signature ~ '^[[:alpha:]][[:alpha:] .''-]{0,39}$');
--> statement-breakpoint
ALTER TABLE message_variants ADD CONSTRAINT message_variants_approved_complete
  CHECK (approved_by IS NULL OR (preheader_template IS NOT NULL AND signature IS NOT NULL));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION message_variants_frozen() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  -- Draft, then approved, then retired; a draft may also be retired. Never back.
  IF OLD.status = 'retired' AND NEW.status <> 'retired' THEN
    RAISE EXCEPTION 'a retired variant stays retired' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'approved' AND NEW.status = 'draft' THEN
    RAISE EXCEPTION 'an approved variant cannot go back to draft; write a new draft' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status <> 'draft' AND (NEW.subject_template <> OLD.subject_template
      OR NEW.body_template <> OLD.body_template OR NEW.step <> OLD.step OR NEW.slot <> OLD.slot
      OR NEW.preheader_template IS DISTINCT FROM OLD.preheader_template
      OR NEW.signature IS DISTINCT FROM OLD.signature
      OR NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.approved_at IS DISTINCT FROM OLD.approved_at) THEN
    RAISE EXCEPTION 'an approved variant''s wording and approval are fixed; write a new draft'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
SELECT 'e1', 1, E'About the revenue from your streams',
  E'You get {{creator_share}} of each sale after sales tax and card fees, and it’s free to join.',
  E'Hi,\n\nOn {{form_date}} you filled in our form, and we promised: “We will reach out to you with a prospect of revenue from your streams.” This is that email.\n\nWe make games, and we pay streamers to sell them. Play one on stream with your own code, and you get {{creator_share}} of each sale after sales tax and card fees. On our horror game that’s about {{per_sale.horror}} a copy.\n\nIt’s free to join. Sign in with Twitch or YouTube and your code and links are ready in about a minute.'
WHERE NOT EXISTS (SELECT 1 FROM message_variants WHERE step = 'e1');
--> statement-breakpoint
INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
SELECT 'e2', 1, E'Start your launch list now',
  E'Every viewer who signs up through your link is credited to you.',
  E'Hi,\n\nOur games aren’t out yet, and that’s your head start. Sign in today and you get a link your viewers can use to say “notify me at launch.”\n\nEveryone who signs up through your link is credited to you. When the game launches, we email them your link, with your code on it. You get {{creator_share}} of each sale after sales tax and card fees made with your code.\n\nSigning in is free and takes about a minute.'
WHERE NOT EXISTS (SELECT 1 FROM message_variants WHERE step = 'e2');

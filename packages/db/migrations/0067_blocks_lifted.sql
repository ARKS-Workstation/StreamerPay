-- M1b.32: mail to an address that was stopped can start again (Creator Terms 26.6, Buyer Terms 4.9,
-- Privacy Policy 17.5). Until now nothing could lift a bounce or a complaint (0010, 0019). We say that
-- we will, within 3 days, once somebody has written to us and we know that the address is theirs.

-- One block of one address. The audit log names it by this and never by the address, since the log
-- is kept for good. A later block of the same address is another one.
ALTER TABLE suppressions
  ADD COLUMN id uuid NOT NULL DEFAULT uuidv7() CONSTRAINT suppressions_id_unique UNIQUE;
--> statement-breakpoint
GRANT DELETE ON suppressions TO sp_app;
--> statement-breakpoint

-- A block goes only when the audit log already says so, and by whom: a founder who gives a reason, or
-- a reply from the address itself with its sender verified, which proves that mail reaches the
-- address and whose it is. A founder's own block is a founder's to lift, and an unsubscribe is nobody's:
-- people turn single kinds of email on again by the switches. Dots and tags are left out of the
-- comparison: which of them count depends on the provider, and the application knows. (A superuser
-- could switch these triggers off, so they do not bind one.)
CREATE FUNCTION suppressions_lifted_on_record() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_setting('is_superuser') = 'on' THEN
    RETURN OLD;
  END IF;
  IF OLD.reason = 'unsubscribe' OR NOT EXISTS (
      SELECT 1 FROM audit_log a
      WHERE a.entity = 'suppression:' || OLD.id::text AND a.action = 'email.unblock'
        AND CASE WHEN a.actor LIKE 'founder:%' THEN a.reason IS NOT NULL
          ELSE OLD.reason <> 'manual' AND EXISTS (
            SELECT 1 FROM inbound_replies r
            WHERE r.id::text = a.after ->> 'reply' AND r.sender_check = 'pass'
              AND translate(split_part(split_part(r.sender, '@', 1), '+', 1), '.', '')
                = translate(split_part(OLD.email_normalized, '@', 1), '.', '')
              AND CASE split_part(r.sender, '@', 2) WHEN 'googlemail.com' THEN 'gmail.com'
                  ELSE split_part(r.sender, '@', 2) END
                = split_part(OLD.email_normalized, '@', 2)
          ) END
  ) THEN
    RAISE EXCEPTION 'a block is lifted only on record, and an unsubscribe never' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END
$$;
--> statement-breakpoint
CREATE TRIGGER suppressions_lifted_on_record BEFORE DELETE ON suppressions
  FOR EACH ROW EXECUTE FUNCTION suppressions_lifted_on_record();
--> statement-breakpoint

-- Who marked an email of ours as spam does not want more of them: when their block goes, an
-- unsubscribe has taken its place by COMMIT.
CREATE FUNCTION suppressions_complaint_remembered() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_setting('is_superuser') <> 'on' AND NOT EXISTS (
      SELECT 1 FROM suppressions s WHERE s.email_normalized = OLD.email_normalized) THEN
    RAISE EXCEPTION 'after a complaint an address stays unsubscribed' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER suppressions_complaint_remembered AFTER DELETE ON suppressions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.reason = 'complaint')
  EXECUTE FUNCTION suppressions_complaint_remembered();
--> statement-breakpoint

-- Resend stops an address of its own accord as well. When our mail to one goes out again, a founder
-- takes it off Resend's list.
ALTER TABLE founder_queue_items DROP CONSTRAINT founder_queue_items_kind_check;
--> statement-breakpoint
ALTER TABLE founder_queue_items ADD CONSTRAINT founder_queue_items_kind_check CHECK (kind IN (
  'fraud_flag', 'review_refund', 'reply', 'reconciliation', 'partial_refund', 'support', 'identity_check',
  'invariant', 'alert', 'reply_check', 'email_unblock'
));

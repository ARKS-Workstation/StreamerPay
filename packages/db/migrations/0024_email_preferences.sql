-- M1a.12: what each address wants from us (plan 3.7, 11.2; design 7.3 email preferences).
--
-- One row per normalized address, for leads and accounts alike: the three kinds of mail a person
-- can turn off (lead and launch mail, nudges, recaps). NULL is the default (on); false is off;
-- true is an explicit "yes", which is what lets one kind back in after an unsubscribe, since a
-- suppression row is never lifted (0010). Receipts and payout notices have no switch.
CREATE TABLE email_preferences (
  email_normalized text PRIMARY KEY CHECK (email_normalized = lower(email_normalized)),
  lead_mail boolean,
  nudges boolean,
  recaps boolean,
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- Kept, not deleted: an opt-out is the person's record.
REVOKE DELETE ON email_preferences FROM sp_app;

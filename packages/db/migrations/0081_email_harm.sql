-- M1a review: what an email of ours led to, by email (plan 11.2, P21). A suppression is about an
-- address and a lead's status moves on when they join, so neither says which email somebody
-- complained about, while a wave pauses itself on the bounces and complaints about the emails it
-- sent. One row for each, by Resend's ID for the email (`messages.provider_id`); it names nobody.
-- No foreign key: the event can come before the send that got the ID has committed, and some of our
-- emails (founder alerts) have no message.
CREATE TABLE email_harm (
  provider_id text NOT NULL,
  reason text NOT NULL CHECK (reason IN ('bounce', 'complaint')),
  at timestamptz NOT NULL,
  PRIMARY KEY (provider_id, reason)
);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON email_harm FROM sp_app;

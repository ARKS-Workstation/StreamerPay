-- Reply intake (plan 11.3 step 1, 4.1).

-- What the server that received a reply found about its From address (its DMARC check). Anyone can
-- write any From, so a reply that fails the check is kept and shown, and nothing acts on it by
-- itself, except that a request to stop is always kept.
ALTER TABLE inbound_replies
  ADD COLUMN sender_check text NOT NULL DEFAULT 'none'
    CHECK (sender_check IN ('pass', 'fail', 'none'));
--> statement-breakpoint

-- One address's replies of the last day (its daily limit), and the replies of a lead or a creator.
CREATE INDEX inbound_replies_sender ON inbound_replies (sender, received_at);
--> statement-breakpoint
CREATE INDEX inbound_replies_lead ON inbound_replies (lead_id, received_at)
  WHERE lead_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX inbound_replies_creator ON inbound_replies (creator_id, received_at)
  WHERE creator_id IS NOT NULL;
--> statement-breakpoint

-- A stored reply is a record: only what is found out about it is filled in later.
REVOKE UPDATE ON inbound_replies FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (classification, model, human_label) ON inbound_replies TO sp_app;

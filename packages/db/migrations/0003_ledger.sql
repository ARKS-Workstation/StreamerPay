-- The ledger (plan 4.1 Ledger, 4.2, 5). Append-only: a change is always a new line that points
-- at the line it changes. Group sums and over-reversal are checked by M0.12's triggers.

-- One shared guard for every append-only table: ledger_entry_groups, ledger_entries, hold_events
-- and creator_boosts here; funnel_events, referral_voids and audit_log when they are created.
CREATE FUNCTION forbid_update_delete() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END
$$;
--> statement-breakpoint

-- One posting: the lines of one sale, boost, refund, dispute step or void. The idempotency key
-- (for example alloc:<order_id>, boost:<order_id>, refund:<stripe_refund_id>) makes a repeated
-- post return the existing group instead of posting twice (AT-11).
CREATE TABLE ledger_entry_groups (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  idempotency_key text NOT NULL UNIQUE CHECK (idempotency_key ~ '^[a-z_]+:[A-Za-z0-9_:.-]+$'),
  kind text NOT NULL CHECK (kind IN (
    'sale', 'boost', 'refund', 'refund_failed', 'dispute_withdrawn', 'dispute_reinstated', 'void', 'cost'
  )),
  order_id uuid REFERENCES orders (id),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX ledger_entry_groups_order ON ledger_entry_groups (order_id) WHERE order_id IS NOT NULL;
--> statement-breakpoint

CREATE TABLE ledger_entries (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  entry_group_id uuid NOT NULL REFERENCES ledger_entry_groups (id),
  -- Position of the line within its group, so a group reads back in the order it was posted.
  position smallint NOT NULL CHECK (position >= 0),
  order_id uuid REFERENCES orders (id),
  account_type text NOT NULL CHECK (account_type IN ('creator', 'publisher', 'platform', 'company_cost')),
  -- The creator (streamer or referrer) or publisher; none for the platform and company accounts.
  account_id uuid,
  line text NOT NULL CHECK (line IN (
    'commission', 'referral', 'platform_share', 'publisher_share', 'boost',
    'reversal', 'referral_reversal', 'referrer_absorbed',
    'unreturned_fee', 'dispute_fee', 'dispute_fee_returned', 'void_transfer'
  )),
  -- Signed US cents. A reversal is negative and points at the line it reverses.
  amount_cents bigint NOT NULL,
  reverses_entry_id uuid REFERENCES ledger_entries (id),
  -- For a referral line: the recruit's commission line it is computed from (plan 5.2, one level).
  source_entry_id uuid REFERENCES ledger_entries (id),
  available_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entry_group_id, position),
  CHECK ((account_type IN ('creator', 'publisher')) = (account_id IS NOT NULL)),
  CHECK ((line = 'referral') = (source_entry_id IS NOT NULL)),
  CHECK (reverses_entry_id IS NULL OR reverses_entry_id <> id),
  CHECK (line NOT IN ('reversal', 'referral_reversal') OR reverses_entry_id IS NOT NULL),
  -- Streamer and referrer money always sits on a creator account; costs never touch one.
  CHECK (line NOT IN ('commission', 'referral', 'boost', 'referral_reversal') OR account_type = 'creator'),
  CHECK (line NOT IN ('unreturned_fee', 'dispute_fee', 'dispute_fee_returned', 'referrer_absorbed')
    OR account_type = 'company_cost')
);
--> statement-breakpoint
CREATE INDEX ledger_entries_account ON ledger_entries (account_type, account_id, available_at);
--> statement-breakpoint
CREATE INDEX ledger_entries_order ON ledger_entries (order_id) WHERE order_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX ledger_entries_reverses ON ledger_entries (reverses_entry_id) WHERE reverses_entry_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX ledger_entries_source ON ledger_entries (source_entry_id) WHERE source_entry_id IS NOT NULL;
--> statement-breakpoint

-- Launch boost slots (T18, plan 5.3): at most 5 per creator, one per order, never given back (P3).
CREATE TABLE creator_boosts (
  creator_id uuid NOT NULL REFERENCES creators (id),
  slot smallint NOT NULL CHECK (slot BETWEEN 1 AND 5),
  order_id uuid NOT NULL UNIQUE REFERENCES orders (id),
  entry_group_id uuid NOT NULL REFERENCES ledger_entry_groups (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (creator_id, slot)
);
--> statement-breakpoint

-- Holds placed on and released from lines, creators or orders (plan 5.6, 12.3, 13).
CREATE TABLE hold_events (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  ledger_entry_id uuid REFERENCES ledger_entries (id),
  creator_id uuid REFERENCES creators (id),
  order_id uuid REFERENCES orders (id),
  action text NOT NULL CHECK (action IN ('place', 'release')),
  reason text NOT NULL CHECK (reason <> ''),
  -- Who acted: 'system:<job>' or 'founder:<user id>'.
  actor text NOT NULL CHECK (actor ~ '^(system|founder):.+$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(ledger_entry_id, creator_id, order_id) >= 1)
);
--> statement-breakpoint
CREATE INDEX hold_events_entry ON hold_events (ledger_entry_id) WHERE ledger_entry_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX hold_events_creator ON hold_events (creator_id) WHERE creator_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX hold_events_order ON hold_events (order_id) WHERE order_id IS NOT NULL;
--> statement-breakpoint

CREATE TRIGGER ledger_entry_groups_append_only BEFORE UPDATE OR DELETE ON ledger_entry_groups
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
CREATE TRIGGER ledger_entry_groups_no_truncate BEFORE TRUNCATE ON ledger_entry_groups
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
CREATE TRIGGER ledger_entries_append_only BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
CREATE TRIGGER ledger_entries_no_truncate BEFORE TRUNCATE ON ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
CREATE TRIGGER hold_events_append_only BEFORE UPDATE OR DELETE ON hold_events
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
CREATE TRIGGER hold_events_no_truncate BEFORE TRUNCATE ON hold_events
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
CREATE TRIGGER creator_boosts_append_only BEFORE UPDATE OR DELETE ON creator_boosts
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
CREATE TRIGGER creator_boosts_no_truncate BEFORE TRUNCATE ON creator_boosts
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint

-- The application may only add and read.
REVOKE UPDATE, DELETE ON ledger_entry_groups, ledger_entries, hold_events, creator_boosts FROM sp_app;

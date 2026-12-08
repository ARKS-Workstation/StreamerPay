-- Kill switches and the status banner (M0.25, plan 3.8, 14.2; design 7.3 Banner). The switches
-- seeded in 0012 stay; this adds the site's status banner as one more row, and makes every change
-- a founder's, written to the audit log in the same transaction.

-- The banner: shown while is_on, as one sentence at a level, with an optional link (a path on the
-- site or an https URL). Only the status_banner row carries these.
ALTER TABLE runtime_switches
  ADD COLUMN message text
    CHECK (message IS NULL OR (char_length(message) BETWEEN 1 AND 200 AND message !~ '[[:cntrl:]]')),
  ADD COLUMN level text CHECK (level IS NULL OR level IN ('info', 'warning', 'danger')),
  ADD COLUMN link text
    CHECK (link IS NULL OR (char_length(link) <= 500 AND link ~ '^(https://[^[:space:][:cntrl:]]+|/([^/[:space:][:cntrl:]][^[:space:][:cntrl:]]*)?)$')),
  ADD CONSTRAINT runtime_switches_banner_only CHECK (
    name = 'status_banner' OR (message IS NULL AND level IS NULL AND link IS NULL)),
  ADD CONSTRAINT runtime_switches_banner_shown CHECK (
    name <> 'status_banner' OR NOT is_on OR (message IS NOT NULL AND level IS NOT NULL));
--> statement-breakpoint
INSERT INTO runtime_switches (name, is_on) VALUES ('status_banner', false);
--> statement-breakpoint
GRANT UPDATE (message, level, link) ON runtime_switches TO sp_app;
--> statement-breakpoint

-- Only a live founder changes a switch, and time moves forward with each change.
CREATE FUNCTION runtime_switches_by_founder() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (
      SELECT 1 FROM founders f JOIN users u ON u.id = f.user_id
      WHERE f.user_id = NEW.changed_by AND u.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'only an owner changes a switch' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.changed_at <= OLD.changed_at THEN
    RAISE EXCEPTION 'a switch change needs a new changed_at' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER runtime_switches_by_founder BEFORE UPDATE ON runtime_switches
  FOR EACH ROW EXECUTE FUNCTION runtime_switches_by_founder();
--> statement-breakpoint
-- Every change has its audit row from the same founder at the same time, by COMMIT (withAudit
-- writes it in the transaction that made the change).
CREATE FUNCTION runtime_switches_audited() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (
      SELECT 1 FROM audit_log a
      WHERE a.action = 'runtime_switch.change' AND a.entity = 'runtime_switch:' || NEW.name
        AND a.actor = 'founder:' || NEW.changed_by::text AND a.at = NEW.changed_at
        AND a.reason IS NOT NULL) THEN
    RAISE EXCEPTION 'switch % changed without an audit row', NEW.name USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER runtime_switches_audited AFTER UPDATE ON runtime_switches
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION runtime_switches_audited();

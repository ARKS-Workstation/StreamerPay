-- The licence agreement (EULA) a player accepts in the game, before it gets its first licence (plan
-- 8.1): one row for each version, licence and install. Every other row is about the account alone,
-- and a person has one of those for each version, as before.
ALTER TABLE terms_acceptances
  ADD COLUMN entitlement_id uuid REFERENCES entitlements (id),
  ADD COLUMN install_id uuid,
  ADD CONSTRAINT terms_acceptances_licence CHECK (
    (entitlement_id IS NULL) = (install_id IS NULL)
    AND (entitlement_id IS NULL OR document = 'eula')
  ),
  DROP CONSTRAINT terms_acceptances_user_id_document_version_key,
  ADD CONSTRAINT terms_acceptances_once
    UNIQUE NULLS NOT DISTINCT (user_id, document, version, entitlement_id, install_id);

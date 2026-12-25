-- A migration that adds a SECURITY DEFINER function gives sp_definer CREATE on the schema for as long
-- as that takes (0008). Only the connecting user could, so each such migration would have needed the
-- admin login. From here on sp_migrator can: it may act as sp_definer anyway (0006), so this lets it
-- do nothing that it could not do before. Runs as the connecting user, which made sp_migrator's own
-- grant in 0000_roles.
GRANT CREATE ON SCHEMA public TO sp_migrator WITH GRANT OPTION;

-- After 0007 created its functions, sp_definer no longer needs CREATE on the schema: without it, no
-- code running as sp_definer can add tables, functions or other objects. A later migration that adds
-- a definer function grants it again around that function and revokes it here the same way. Runs as
-- the connecting user, which made the grant in 0000_roles.
REVOKE CREATE ON SCHEMA public FROM sp_definer;

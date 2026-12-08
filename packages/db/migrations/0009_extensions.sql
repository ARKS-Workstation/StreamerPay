-- Extensions need more than the owner role's rights, so this runs as the connecting user, like the
-- role migrations. btree_gist lets an EXCLUDE constraint compare uuids with = (the one-nudge-per-
-- 14-days rule, T32). It is a trusted extension, available on DigitalOcean's managed PostgreSQL.
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Whether new streamers can sign up (M1a.28, plan 15 M1a, 17.2). One more row beside the kill
-- switches, so a founder changes it the same way: in the console, with a reason, audited. Until
-- one does (changed_by is null), the environment decides: closed in production, where the legal
-- texts must be final first, and open everywhere else.
INSERT INTO runtime_switches (name, is_on) VALUES ('signups_open', false);

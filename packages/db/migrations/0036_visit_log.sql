-- The visit log (plan 9.3, 10.6): each visit is looked for among the earlier ones of the same browser,
-- by its address's hash, or by its device's where visits keep one (M1a.44).
CREATE INDEX visits_address ON visits (ip_hmac, code_id, occurred_at) WHERE ip_hmac IS NOT NULL;
--> statement-breakpoint
CREATE INDEX visits_device ON visits (device_hash, code_id, occurred_at) WHERE device_hash IS NOT NULL;
--> statement-breakpoint
-- What was logged stays as it was, until it is deleted after 90 days (P20).
REVOKE UPDATE ON visits FROM sp_app;

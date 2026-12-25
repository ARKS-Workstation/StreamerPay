-- Crash reports (plan 8.2, 8.6). `id` is the one the game made for the crash, so a crash that is
-- reported twice counts once. This is when it happened, by the device's clock; `created_at` is when
-- we heard of it.
ALTER TABLE crash_reports ADD COLUMN occurred_at timestamptz NOT NULL DEFAULT now();
--> statement-breakpoint
-- What crashed on a buyer's devices, for a request that says the game does not work (6.6).
CREATE INDEX crash_reports_install ON crash_reports (install_id, created_at);
--> statement-breakpoint
-- The retention job deletes them after 90 days (P20; Privacy Policy 9.1). Nobody changes them.
CREATE INDEX crash_reports_created ON crash_reports (created_at);
--> statement-breakpoint
GRANT DELETE ON crash_reports TO sp_app;

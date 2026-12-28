-- M4 review: a sale made while alerts are off for its code (T54, Creator Terms 21.3 (d)). It counts on
-- the overlay like any other, and neither the overlay nor the badge ever shows it.
ALTER TABLE sale_events ADD COLUMN silent boolean NOT NULL DEFAULT false;
--> statement-breakpoint
GRANT INSERT (silent) ON sale_events TO sp_app;

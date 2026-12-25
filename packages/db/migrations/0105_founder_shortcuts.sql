-- A founder can switch the console's single-key shortcuts off for themself (design 8.2, WCAG 2.1.4).
-- It is the one thing about a founder that the application may change: who is one stays the owners'.
ALTER TABLE founders ADD COLUMN shortcuts boolean NOT NULL DEFAULT true;
--> statement-breakpoint
GRANT UPDATE (shortcuts) ON founders TO sp_app;

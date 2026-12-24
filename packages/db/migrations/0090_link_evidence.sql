-- What shows that a streamer's link works (M1b.29, plan 10.3, P18): somebody else opened it. That is
-- told when a visit is logged, by who is signed in on that browser and by where the streamer's
-- dashboard was opened from. A moment later the address is gone, and next month its hash is made
-- with another key. False for a visit nobody can tell of, as for those there are now.
ALTER TABLE visits ADD COLUMN from_viewer boolean NOT NULL DEFAULT false;
--> statement-breakpoint
-- The stages of the funnel (11.7) that a streamer reaches once, whoever sees it first.
CREATE UNIQUE INDEX funnel_events_once ON funnel_events (subject_id, event)
  WHERE event IN ('creator.link_live', 'creator.activated', 'referral.first_recruit_activated');

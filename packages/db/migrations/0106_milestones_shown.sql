-- Which milestones a streamer has seen the card of (design 6.2, 7.2): each has one card, once. That
-- they were reached is in funnel_events, and creators.invite_unlocked_at.
ALTER TABLE dashboard_settings
  ADD COLUMN milestones_shown text[] NOT NULL DEFAULT '{}'
    CHECK (array_position(milestones_shown, NULL) IS NULL AND cardinality(milestones_shown) <= 20);

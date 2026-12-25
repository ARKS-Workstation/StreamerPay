-- How many chapters a licence has sent within a day (`CHAPTER_EVENTS_PER_LICENCE`, plan 8.2). It goes
-- by when they came: `occurred_at` is what the device says.
CREATE INDEX game_events_received ON game_events (entitlement_id, received_at);

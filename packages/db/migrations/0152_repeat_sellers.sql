-- M4.16: a streamer sells again only once, whoever finds it out (plan 11.7 S7, P32).
CREATE UNIQUE INDEX funnel_events_repeat_seller ON funnel_events (subject_id)
  WHERE event = 'creator.repeat_seller';

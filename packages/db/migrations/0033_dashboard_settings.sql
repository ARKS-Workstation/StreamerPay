-- What a creator set about their own dashboard (design 7.3, 8.1, 8.2). No row means the defaults.
CREATE TABLE dashboard_settings (
  creator_id uuid PRIMARY KEY REFERENCES creators (id),
  -- Single-key shortcuts; people who speak to their computer need to turn them off (WCAG 2.1.4).
  shortcuts boolean NOT NULL DEFAULT true,
  -- Streamer-safe mode is on: amounts and private details are masked.
  streamer_safe boolean NOT NULL DEFAULT false,
  -- It turns itself on when we see them go live (10.1), and stays on until they turn it off.
  streamer_safe_auto boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);

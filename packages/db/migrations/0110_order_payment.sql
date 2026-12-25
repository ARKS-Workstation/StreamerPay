-- M2.6: what an order keeps for tax, for disputes and for the self-purchase check (plan 5.5, 6.7, 13),
-- and what keeps two workers from applying Stripe's news in the wrong order (plan 6.4).

ALTER TABLE orders
  -- The buyer's address under the other keys we still had when they ordered. A dashboard opened last
  -- month was seen under last month's key (13, AT-26), and the address itself is gone by then.
  ADD COLUMN ip_hmac_earlier text[] NOT NULL DEFAULT '{}',
  -- Where that address was, for a dispute (6.7).
  ADD COLUMN ip_country text CHECK (ip_country ~ '^[A-Z]{2}$'),
  -- What the tax was based on, as the buyer gave it to Stripe. The state only where one decides it.
  ADD COLUMN tax_country text CHECK (tax_country ~ '^[A-Z]{2}$'),
  ADD COLUMN tax_state text CHECK (char_length(tax_state) BETWEEN 1 AND 64),
  -- How often Stripe's news were applied. A job reads it, asks Stripe, and starts over if it moved in
  -- the meantime: what it holds may then be older than what is already applied.
  ADD COLUMN sync_seq integer NOT NULL DEFAULT 0 CHECK (sync_seq >= 0),
  ADD CONSTRAINT orders_ip_hashes CHECK (
    (ip_hmac IS NOT NULL OR ip_hmac_earlier = '{}')
    AND ip_hmac ~ '^[0-9a-f]{64}$'
    AND array_position(ip_hmac_earlier, NULL) IS NULL
    AND array_to_string(ip_hmac_earlier, ',') ~ '^([0-9a-f]{64}(,[0-9a-f]{64})*)?$'
  ),
  -- The name is older than the rule: an order keeps the hash of the device's ID (`deviceHash` in
  -- @sp/domain, as `account_sightings` does), never the ID.
  ADD CONSTRAINT orders_device_hash CHECK (device_id ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT orders_tax_state_of_country CHECK (tax_state IS NULL OR tax_country IS NOT NULL);
--> statement-breakpoint
COMMENT ON COLUMN orders.device_id IS 'SHA-256 of the device ID, never the ID itself';
--> statement-breakpoint
GRANT UPDATE (ip_hmac_earlier, ip_country, tax_country, tax_state, sync_seq) ON orders TO sp_app;
--> statement-breakpoint
-- Payment pages still open, or left without a word from Stripe: a job asks what became of them.
CREATE INDEX orders_unpaid ON orders (created_at) WHERE status = 'created';
--> statement-breakpoint

-- A refund that nobody asked for and no founder decided: an early fraud warning (13), or a second
-- order of one buyer for one game that was paid all the same (6.4).
ALTER TABLE refunds DROP CONSTRAINT refunds_path_check;
--> statement-breakpoint
ALTER TABLE refunds ADD CONSTRAINT refunds_path_check
  CHECK (path IN ('self_serve', 'review', 'auto_approved', 'automatic', 'external'));

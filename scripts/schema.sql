-- schema.sql — table + indexes for the products API.
-- Run once on a fresh Neon database. (seed.js also runs this automatically, so
-- you normally don't need to run it by hand; it's committed for easy review.)

CREATE TABLE IF NOT EXISTS products (
  id          BIGSERIAL PRIMARY KEY,            -- unique id + monotonic tiebreaker
  name        TEXT NOT NULL,
  category    TEXT NOT NULL,
  price       NUMERIC(10, 2) NOT NULL,          -- exact money math (no float error)
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(), -- immutable: our sort/order key
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()  -- mutable: changes on update
);

-- Index 1 — browsing ALL products, newest first.
-- Order matches our ORDER BY (created_at DESC, id DESC) exactly, so the keyset
-- query becomes an index range scan with no separate sort step.
CREATE INDEX IF NOT EXISTS idx_products_created_id
  ON products (created_at DESC, id DESC);

-- Index 2 — browsing WITHIN a category, newest first.
-- category first lets Postgres seek straight to that category's rows, already in
-- (created_at DESC, id DESC) order. Without it, a category filter on 200k rows is
-- a full scan + sort. This is the O(log n) vs O(n) difference.
CREATE INDEX IF NOT EXISTS idx_products_category_created_id
  ON products (category, created_at DESC, id DESC);

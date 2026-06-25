// seed.js — generate ~200,000 products quickly.
//
// The assignment warns: "don't do a slow approach in a loop." A loop of 200k
// single-row INSERTs would pay parse + plan + network round-trip 200k times and
// take many minutes. Instead we build BATCHED multi-row INSERTs (5,000 rows per
// statement) inside a transaction — ~40 round-trips total instead of 200k.

import pg from 'pg';
import 'dotenv/config';

const { Pool } = pg;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

// Uneven distribution on purpose (some categories much larger than others), so
// category filtering and counts look realistic.
const CATEGORIES = [
  'rings', 'rings', 'rings',        // weighted heavier
  'necklaces', 'necklaces',
  'earrings', 'earrings',
  'bracelets',
  'pendants',
  'bangles',
  'chains',
  'anklets',
];

const TOTAL = 200_000;
const BATCH_SIZE = 5_000;
const COLUMNS_PER_ROW = 4; // name, category, price, created_at

const TWO_YEARS_MS = 2 * 365 * 24 * 60 * 60 * 1000;

function randomProduct(now) {
  const category = CATEGORIES[Math.floor(Math.random() * CATEGORIES.length)];
  const suffix = Math.floor(100000 + Math.random() * 900000); // 6 digits
  const name = `${category[0].toUpperCase()}${category.slice(1)} Product ${suffix}`;
  const price = (100 + Math.random() * 49900).toFixed(2); // 100.00 - 50000.00
  // Spread created_at randomly across the last 2 years so newest-first ordering
  // is meaningful and timestamps mostly differ (with occasional collisions that
  // exercise the id tiebreaker).
  const createdAt = new Date(now - Math.random() * TWO_YEARS_MS).toISOString();
  return [name, category, price, createdAt];
}

async function ensureSchema() {
  console.log('Creating table and indexes (if not present)...');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS products (
      id          BIGSERIAL PRIMARY KEY,
      name        TEXT NOT NULL,
      category    TEXT NOT NULL,
      price       NUMERIC(10, 2) NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_products_created_id
      ON products (created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_products_category_created_id
      ON products (category, created_at DESC, id DESC);
  `);
}

// Insert one batch of `rows` ([name, category, price, createdAt][]) in a single
// statement: INSERT ... VALUES ($1,$2,$3,$4),($5,$6,$7,$8),...
async function insertBatch(client, rows) {
  const placeholders = [];
  const values = [];
  rows.forEach((row, i) => {
    const base = i * COLUMNS_PER_ROW;
    placeholders.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4})`);
    values.push(row[0], row[1], row[2], row[3]);
  });
  await client.query(
    `INSERT INTO products (name, category, price, created_at)
     VALUES ${placeholders.join(', ')}`,
    values
  );
}

async function seed() {
  await ensureSchema();

  // Start clean so re-running gives exactly TOTAL rows (idempotent dataset).
  console.log('Clearing existing products...');
  await pool.query('TRUNCATE products RESTART IDENTITY');

  console.log(`Seeding ${TOTAL.toLocaleString()} products in batches of ${BATCH_SIZE.toLocaleString()}...`);
  const startTime = Date.now();
  const now = Date.now();

  const client = await pool.connect();
  try {
    // One transaction for the whole load: faster (single fsync at commit) and
    // all-or-nothing if something fails midway.
    await client.query('BEGIN');

    for (let inserted = 0; inserted < TOTAL; inserted += BATCH_SIZE) {
      const size = Math.min(BATCH_SIZE, TOTAL - inserted);
      const rows = Array.from({ length: size }, () => randomProduct(now));
      await insertBatch(client, rows);

      const done = inserted + size;
      const pct = Math.round((done / TOTAL) * 100);
      process.stdout.write(`\r  Progress: ${done.toLocaleString()}/${TOTAL.toLocaleString()} (${pct}%)`);
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`\nDone! Seeded ${TOTAL.toLocaleString()} products in ${elapsed}s.`);
  await pool.end();
}

seed().catch((err) => {
  console.error('\nSeed failed:', err);
  process.exit(1);
});

// db.js — the single PostgreSQL connection pool for the whole app.
//
// WHY a pool (and not a fresh connection per request):
// Opening a Postgres connection is expensive (TCP + TLS handshake + auth, ~tens
// of ms). Under load we'd pay that on every request and quickly exhaust Neon's
// free-tier connection limit. A pool keeps a small set of connections open and
// hands them out, so requests reuse warm connections.

import pg from 'pg';
import 'dotenv/config';

const { Pool } = pg;

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Neon requires TLS. rejectUnauthorized:false accepts Neon's cert without us
  // shipping a CA bundle — fine for this managed provider.
  ssl: { rejectUnauthorized: false },
  max: 10, // small cap: Neon free tier has limited connections; 10 is plenty here
  idleTimeoutMillis: 30000, // release idle connections after 30s
  connectionTimeoutMillis: 5000, // fail fast if the DB is unreachable
});

// A pooled connection can die in the background (network blip, DB restart).
// Without this listener that emits an 'error' event that would crash the process.
pool.on('error', (err) => {
  console.error('Unexpected error on idle Postgres client:', err);
});

// Thin helper so callers don't import `pool` directly everywhere.
export function query(text, params) {
  return pool.query(text, params);
}

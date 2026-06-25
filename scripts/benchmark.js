// benchmark.js — measures WHY keyset beats OFFSET as you page deeper.
//
// For each "page depth" we run the same newest-first page two ways:
//   - OFFSET depth LIMIT 20  -> Postgres must scan and throw away `depth` rows
//   - keyset (created_at,id) < cursor LIMIT 20 -> Postgres seeks via the index
//
// Expectation: OFFSET time grows roughly linearly with depth; keyset stays flat.

import pg from 'pg';
import 'dotenv/config';

const { Pool } = pg;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

const PAGE_SIZE = 20;
const DEPTHS = [0, 1000, 10000, 50000, 100000, 190000];
const RUNS = 5; // take the best of N to reduce noise

async function timeQuery(text, params) {
  let best = Infinity;
  for (let i = 0; i < RUNS; i++) {
    const start = process.hrtime.bigint();
    await pool.query(text, params);
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    if (ms < best) best = ms;
  }
  return best;
}

// Find the (created_at, id) that sits at `depth` so the keyset query starts from
// the same place the OFFSET query would.
async function cursorAtDepth(depth) {
  if (depth === 0) return null;
  const { rows } = await pool.query(
    `SELECT created_at, id FROM products
     ORDER BY created_at DESC, id DESC
     LIMIT 1 OFFSET $1`,
    [depth]
  );
  return rows[0] || null;
}

// Pull the "Execution Time" line out of an EXPLAIN ANALYZE result. This is the
// time Postgres spent EXECUTING the query on the server, with the network
// round-trip excluded — so it isolates the algorithm's true cost.
function execTimeFromPlan(planRows) {
  const line = planRows.find((l) => l.includes('Execution Time'));
  return line ? parseFloat(line.split(':')[1]) : null;
}

async function serverExecTime(text, params) {
  let best = Infinity;
  for (let i = 0; i < RUNS; i++) {
    const r = await pool.query(`EXPLAIN ANALYZE ${text}`, params);
    const ms = execTimeFromPlan(r.rows.map((row) => row['QUERY PLAN']));
    if (ms !== null && ms < best) best = ms;
  }
  return best;
}

async function main() {
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM products');
  console.log(`Benchmarking against ${rows[0].n.toLocaleString()} rows (best of ${RUNS} runs each).`);

  // -- Table 1: server-side execution time (network excluded) --
  // This is the honest comparison of the two algorithms. Keyset should stay
  // flat; OFFSET should grow with depth.
  console.log('\n[1] Server-side execution time (EXPLAIN ANALYZE, network excluded)');
  console.log('depth      | OFFSET (ms) | keyset (ms) | speedup');
  console.log('-----------|-------------|-------------|--------');
  for (const depth of DEPTHS) {
    const offsetMs = await serverExecTime(
      `SELECT id, name, category, price, created_at, updated_at
       FROM products ORDER BY created_at DESC, id DESC LIMIT $1 OFFSET $2`,
      [PAGE_SIZE, depth]
    );
    const cursor = await cursorAtDepth(depth);
    const keysetMs = await serverExecTime(
      `SELECT id, name, category, price, created_at, updated_at
       FROM products
       ${cursor ? 'WHERE (created_at, id) < ($1, $2)' : ''}
       ORDER BY created_at DESC, id DESC LIMIT ${PAGE_SIZE}`,
      cursor ? [cursor.created_at, cursor.id] : []
    );
    const speedup = keysetMs > 0 ? (offsetMs / keysetMs).toFixed(0) : '—';
    console.log(
      `${String(depth).padEnd(10)} | ${offsetMs.toFixed(3).padStart(11)} | ` +
      `${keysetMs.toFixed(3).padStart(11)} | ${speedup}x`
    );
  }

  // -- Table 2: end-to-end wall-clock (includes network round-trip) --
  // What a client actually feels. On a remote DB this is dominated by network
  // latency, so the per-query difference is partly hidden under that floor.
  console.log('\n[2] End-to-end wall-clock from this machine (includes network latency)');
  console.log('depth      | OFFSET (ms) | keyset (ms)');
  console.log('-----------|-------------|------------');
  for (const depth of DEPTHS) {
    const offsetMs = await timeQuery(
      `SELECT id, name, category, price, created_at, updated_at
       FROM products ORDER BY created_at DESC, id DESC LIMIT $1 OFFSET $2`,
      [PAGE_SIZE, depth]
    );
    const cursor = await cursorAtDepth(depth);
    const keysetMs = await timeQuery(
      `SELECT id, name, category, price, created_at, updated_at
       FROM products
       ${cursor ? 'WHERE (created_at, id) < ($2, $3)' : ''}
       ORDER BY created_at DESC, id DESC LIMIT $1`,
      cursor ? [PAGE_SIZE, cursor.created_at, cursor.id] : [PAGE_SIZE]
    );
    console.log(
      `${String(depth).padEnd(10)} | ${offsetMs.toFixed(2).padStart(11)} | ${keysetMs.toFixed(2).padStart(10)}`
    );
  }

  console.log('\nKeyset stays flat because it index-seeks straight to the cursor;');
  console.log('OFFSET degrades because it walks and discards every skipped row.');
  console.log('(If table 2 looks flat, network latency is the floor — table 1 is the true algorithm cost.)');
  await pool.end();
}

main().catch((err) => {
  console.error('benchmark failed:', err);
  process.exit(1);
});

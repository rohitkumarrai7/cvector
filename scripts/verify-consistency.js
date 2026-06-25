// verify-consistency.js — PROOF of requirement #2.
//
// The hard requirement: if products are added/updated WHILE someone is browsing,
// they must not see the same product twice or miss one.
//
// This script proves that empirically. It walks through EVERY page from the start
// and, partway through the walk, mutates the data exactly like the assignment
// describes (inserts 50 new products + updates 50 existing ones). Then it checks
// the invariant:
//
//   Every product that existed when the walk started, and still exists, must be
//   returned EXACTLY ONCE. No duplicates, no misses.
//   (Brand-new products inserted mid-walk are allowed to be missing — the user
//    simply hasn't scrolled back to the top to see them yet.)
//
// To make the contrast obvious, we run the SAME test twice: once with keyset
// (cursor) pagination — which must PASS — and once with OFFSET pagination, which
// FAILS the moment rows are inserted. That failure is the whole reason we use
// keyset.

import pg from 'pg';
import 'dotenv/config';
import { encodeCursor, decodeCursor } from '../src/validate.js';

const { Pool } = pg;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

const PAGE_SIZE = 1000;
const MUTATE_AFTER_PAGE = 5; // inject the insert/update burst after this many pages
const INSERT_COUNT = 50;
const UPDATE_COUNT = 50;
const TEST_TAG = 'VERIFY-TEST'; // marker so we can clean up inserted rows afterwards

// --- the two pagination strategies, both ordering newest-first ---------------

// Keyset: "give me the next page AFTER this exact row". Stable under inserts.
async function keysetPage(cursor) {
  let text = `SELECT id, created_at FROM products`;
  const params = [];
  if (cursor) {
    params.push(cursor.created_at, cursor.id);
    text += ` WHERE (created_at, id) < ($1, $2)`;
  }
  text += ` ORDER BY created_at DESC, id DESC LIMIT ${PAGE_SIZE}`;
  const { rows } = await pool.query(text, params);
  const last = rows[rows.length - 1];
  const next = rows.length === PAGE_SIZE ? encodeCursor(last.created_at, last.id) : null;
  return { ids: rows.map((r) => String(r.id)), next };
}

// Offset: "give me page N". Breaks when rows are inserted at the top, because
// every later page shifts down and you re-read rows you already saw.
async function offsetPage(pageIndex) {
  const { rows } = await pool.query(
    `SELECT id FROM products
     ORDER BY created_at DESC, id DESC
     LIMIT ${PAGE_SIZE} OFFSET ${pageIndex * PAGE_SIZE}`
  );
  return { ids: rows.map((r) => String(r.id)), more: rows.length === PAGE_SIZE };
}

// --- the mutation injected mid-walk ------------------------------------------

// Insert INSERT_COUNT new products (newest created_at -> they sort to the very
// top) and bump updated_at on UPDATE_COUNT rows the walker has NOT seen yet.
// The update is the key test of "sort by an immutable column": because we order
// by created_at (which doesn't change), an updated row keeps its position and is
// still seen exactly once. If we had ordered by updated_at it would jump to the
// top and be skipped.
async function injectMutation(unseenSampleCursor) {
  // 50 inserts at the top
  const values = [];
  const placeholders = [];
  for (let i = 0; i < INSERT_COUNT; i++) {
    const b = i * 3;
    placeholders.push(`($${b + 1}, $${b + 2}, $${b + 3}, NOW())`);
    values.push(`${TEST_TAG} new product ${i}`, 'rings', '999.00');
  }
  await pool.query(
    `INSERT INTO products (name, category, price, created_at)
     VALUES ${placeholders.join(', ')}`,
    values
  );

  // 50 updates on rows BELOW the current cursor (not yet seen by the walker).
  await pool.query(
    `UPDATE products
     SET updated_at = NOW(), price = price + 1
     WHERE id IN (
       SELECT id FROM products
       WHERE (created_at, id) < ($1, $2)
       ORDER BY created_at DESC, id DESC
       LIMIT $3
     )`,
    [unseenSampleCursor.created_at, unseenSampleCursor.id, UPDATE_COUNT]
  );
}

// --- the test harness ---------------------------------------------------------

async function snapshot() {
  // ids that exist right now, and the max id (anything bigger is "new" later)
  const { rows } = await pool.query('SELECT id FROM products');
  const ids = new Set(rows.map((r) => String(r.id)));
  const maxId = rows.reduce((m, r) => Math.max(m, Number(r.id)), 0);
  return { ids, maxId };
}

function analyze(label, snapshotIds, maxId, seen) {
  const seenSet = new Set();
  let duplicates = 0;
  for (const id of seen) {
    if (seenSet.has(id)) duplicates++;
    seenSet.add(id);
  }
  // misses: snapshot rows (everything that existed at the start) we never returned
  let misses = 0;
  for (const id of snapshotIds) {
    if (!seenSet.has(id)) misses++;
  }
  const pass = duplicates === 0 && misses === 0;
  console.log(`\n[${label}]`);
  console.log(`  rows at snapshot : ${snapshotIds.size}`);
  console.log(`  rows returned    : ${seen.length}`);
  console.log(`  duplicates       : ${duplicates}`);
  console.log(`  missed (existing): ${misses}`);
  console.log(`  result           : ${pass ? 'PASS ✅ (no duplicates, no misses)' : 'FAIL ❌'}`);
  return pass;
}

async function runKeyset() {
  const { ids: snapshotIds, maxId } = await snapshot();
  const seen = [];
  let cursor = null;
  let page = 0;
  let mutated = false;

  while (true) {
    const { ids, next } = await keysetPage(cursor);
    if (ids.length === 0) break;
    seen.push(...ids);

    if (!mutated && page === MUTATE_AFTER_PAGE && next) {
      // mutate using the current cursor so updates land on not-yet-seen rows
      await injectMutation(decodeCursor(next));
      mutated = true;
    }
    if (!next) break;
    cursor = decodeCursor(next);
    page++;
  }
  return analyze('KEYSET (cursor) pagination', snapshotIds, maxId, seen);
}

async function runOffset() {
  const { ids: snapshotIds, maxId } = await snapshot();
  const seen = [];
  let page = 0;
  let mutated = false;

  while (true) {
    const { ids, more } = await offsetPage(page);
    if (ids.length === 0) break;
    seen.push(...ids);

    if (!mutated && page === MUTATE_AFTER_PAGE && more) {
      // same burst of inserts; offset has no stable cursor so we just insert
      const { rows } = await pool.query(
        `SELECT created_at, id FROM products
         ORDER BY created_at DESC, id DESC
         LIMIT 1 OFFSET ${(page + 1) * PAGE_SIZE}`
      );
      const c = rows[0]
        ? { created_at: rows[0].created_at.toISOString(), id: String(rows[0].id) }
        : { created_at: new Date().toISOString(), id: '0' };
      await injectMutation(c);
      mutated = true;
    }
    if (!more) break;
    page++;
  }
  return analyze('OFFSET pagination (for contrast)', snapshotIds, maxId, seen);
}

async function cleanup() {
  await pool.query(`DELETE FROM products WHERE name LIKE $1`, [`${TEST_TAG}%`]);
}

async function main() {
  console.log('Proving pagination consistency under concurrent inserts + updates.');
  console.log(`(page size ${PAGE_SIZE}, mutate after page ${MUTATE_AFTER_PAGE}: ` +
    `+${INSERT_COUNT} inserts, ${UPDATE_COUNT} updates)`);

  const keysetPass = await runKeyset();
  await cleanup();

  const offsetPass = await runOffset();
  await cleanup();

  console.log('\n--------------------------------------------------------');
  console.log('Keyset is the correct choice: it PASSES while data changes.');
  console.log('Offset is shown only to demonstrate the bug it causes.');
  console.log('--------------------------------------------------------');

  await pool.end();
  // The script's own success = keyset passing. Offset is EXPECTED to fail.
  process.exit(keysetPass ? 0 : 1);
}

main().catch(async (err) => {
  console.error('verify-consistency failed:', err);
  try { await cleanup(); } catch {}
  await pool.end();
  process.exit(1);
});

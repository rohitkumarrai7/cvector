// products.js — all /api/products routes.
//
// This file contains the core of the assignment: keyset (cursor) pagination.

import express from 'express';
import { pool } from '../db.js';
import { parseLimit, encodeCursor, decodeCursor } from '../validate.js';

const router = express.Router();

// Columns we return. Listed explicitly (not SELECT *) so the response shape is
// stable and we only read what we need.
const COLUMNS = 'id, name, category, price, created_at, updated_at';

// Build the keyset SELECT for a page.
//
// Two dimensions decide the query:
//   - filtered?  -> is there a category filter
//   - first page? -> is there a cursor (a previous "last row seen")
//
// The cursor condition is written as a Postgres ROW-VALUE comparison:
//     (created_at, id) < ($cursorTime, $cursorId)
// This is exactly equivalent to:
//     created_at < $cursorTime OR (created_at = $cursorTime AND id < $cursorId)
// but it maps 1:1 onto our composite index (created_at DESC, id DESC), so Postgres
// can satisfy it with a single index range scan instead of a sort.
//
// We always fetch limit + 1 rows. If we get the extra row, we know there's a next
// page (hasMore) and we drop it before returning.
function buildPageQuery({ category, cursor, limit }) {
  const params = [];
  const where = [];

  if (category) {
    params.push(category);
    where.push(`category = $${params.length}`);
  }

  if (cursor) {
    params.push(cursor.created_at);
    const timeIdx = params.length;
    params.push(cursor.id);
    const idIdx = params.length;
    // Row-value comparison = "everything strictly after the last row we showed".
    where.push(`(created_at, id) < ($${timeIdx}, $${idIdx})`);
  }

  params.push(limit + 1); // +1 to detect whether another page exists
  const limitIdx = params.length;

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const text = `
    SELECT ${COLUMNS}
    FROM products
    ${whereSql}
    ORDER BY created_at DESC, id DESC
    LIMIT $${limitIdx}`;

  return { text, params };
}

// GET /api/products?category=&cursor=&limit=
// Returns one page of products, newest first, plus a nextCursor for the next page.
router.get('/', async (req, res) => {
  const limit = parseLimit(req.query.limit);
  const category = req.query.category ? String(req.query.category).trim() : null;

  // Decode the cursor up front. A malformed cursor is a client error (400), not a
  // server error — and we must never feed raw cursor text into SQL.
  let cursor = null;
  if (req.query.cursor) {
    cursor = decodeCursor(String(req.query.cursor));
    if (!cursor) {
      return res.status(400).json({ error: 'Invalid cursor', code: 'BAD_CURSOR' });
    }
  }

  const { text, params } = buildPageQuery({ category, cursor, limit });

  try {
    const start = process.hrtime.bigint();
    const result = await pool.query(text, params);
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;

    const hasMore = result.rows.length > limit;
    const rows = hasMore ? result.rows.slice(0, limit) : result.rows;

    const lastRow = rows[rows.length - 1];
    const nextCursor = hasMore && lastRow
      ? encodeCursor(lastRow.created_at, lastRow.id)
      : null;

    // Surface the DB time so it's visible in the browser network tab without
    // digging through server logs.
    res.set('X-Query-Time-Ms', elapsedMs.toFixed(2));
    res.json({ data: rows, nextCursor, hasMore, count: rows.length });
  } catch (err) {
    console.error('GET /api/products failed:', err);
    res.status(500).json({ error: 'Internal server error', code: 'DB_ERROR' });
  }
});

// GET /api/products/categories
// Returns each distinct category with its product count. Handy for a filter UI.
router.get('/categories', async (_req, res) => {
  try {
    const result = await pool.query(
      `SELECT category, COUNT(*)::int AS count
       FROM products
       GROUP BY category
       ORDER BY count DESC`
    );
    // Categories change rarely but this is read on every filter render. Let
    // clients/CDNs cache it for 5 minutes instead of hitting the DB each time.
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ data: result.rows });
  } catch (err) {
    console.error('GET /api/products/categories failed:', err);
    res.status(500).json({ error: 'Internal server error', code: 'DB_ERROR' });
  }
});

// GET /api/products/explain
// Runs EXPLAIN ANALYZE on the real paginated query so we can see the plan and
// prove it uses the composite index. Off by default in production (don't leak
// internals / keep it off the hot path), but can be turned back on for a review
// by setting ENABLE_EXPLAIN=true — handy for showing the query plan live.
if (process.env.NODE_ENV !== 'production' || process.env.ENABLE_EXPLAIN === 'true') {
  router.get('/explain', async (req, res) => {
    const limit = parseLimit(req.query.limit);
    const category = req.query.category ? String(req.query.category).trim() : null;
    let cursor = null;
    if (req.query.cursor) {
      cursor = decodeCursor(String(req.query.cursor));
      if (!cursor) {
        return res.status(400).json({ error: 'Invalid cursor', code: 'BAD_CURSOR' });
      }
    }
    const { text, params } = buildPageQuery({ category, cursor, limit });
    try {
      const result = await pool.query(`EXPLAIN ANALYZE ${text}`, params);
      res.json({ plan: result.rows.map((r) => r['QUERY PLAN']) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
}

export default router;

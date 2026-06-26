# CodeVector Products API

A small backend that browses **~200,000 products** newest-first, filters by
category, and paginates — built to stay **fast** and **correct while data is
changing**. Plain Node.js + Express + raw SQL on PostgreSQL (Neon).

> The whole point of this task isn't lines of code — it's two things: pagination
> that's fast on real-sized data, and pagination that never shows a duplicate or
> skips a row when products are added/updated mid-browse. Both are solved with
> **keyset (cursor) pagination** plus the right indexes.

---

## TL;DR — what I chose and why

| Decision | Why |
|---|---|
| **Keyset / cursor pagination** (not `OFFSET`) | `OFFSET` scans+discards N rows (slow at depth) and shifts when rows are inserted → duplicates/skips. Keyset anchors on the last row seen, so it's fast *and* stable. |
| **Sort by `created_at` (immutable), tiebreak on `id`** | `created_at` never changes, so an *update* can't move a row → no dup/skip. `id` breaks ties when many rows share a timestamp (common after bulk seeding). |
| **Two composite indexes** | One for all-products browse, one for category-filtered browse. Both match the `ORDER BY` exactly, so queries are index range scans with no sort step. |
| **Raw `pg`, no ORM** | Every query is visible and explainable. The sophistication is in the SQL, not a query builder. |
| **Batched seed (5,000 rows/INSERT, one transaction)** | 200k rows in ~seconds instead of minutes. A per-row loop pays parse/plan/round-trip overhead 200k times. |
| **Connection pool (`pg.Pool`, max 10)** | Reuses warm connections; respects Neon free-tier connection limits. |
| **Plain JavaScript** | Fewest moving parts to explain line-by-line in the live round. |

---

## The core idea: why `OFFSET` is wrong here

Naive pagination:

```sql
SELECT * FROM products ORDER BY created_at DESC LIMIT 20 OFFSET 200;
```

Two problems:

1. **Slow at depth.** `OFFSET 190000` makes Postgres walk and throw away 190,000
   rows before returning 20. Cost grows with how deep you page.
2. **Wrong under writes.** If 50 products are inserted at the top while a user is
   on page 5, every later row shifts down by 50 positions. The next `OFFSET`
   request re-returns rows the user already saw (**duplicates**) or jumps past
   rows (**skips**). This violates requirement #2 directly.

### Keyset pagination

Instead of "give me page 5", we ask "give me the next 20 rows **after this exact
row**". The cursor encodes the last row the user saw: `(created_at, id)`.

```sql
-- next page
SELECT id, name, category, price, created_at, updated_at
FROM products
WHERE (created_at, id) < ($1, $2)     -- $1 = cursor created_at, $2 = cursor id
ORDER BY created_at DESC, id DESC
LIMIT $3;                              -- we pass limit+1 to know if more exist
```

`(created_at, id) < ($1, $2)` is a Postgres **row-value comparison**, equivalent
to:

```sql
created_at < $1 OR (created_at = $1 AND id < $2)
```

…but it maps 1:1 onto the index `(created_at DESC, id DESC)`, so Postgres seeks
straight to the cursor position — O(log n) — and reads forward.

**Why it's correct under writes:**
- **Inserts** get the newest `created_at`, so they appear at the *top* (page 1).
  A user already past the top never sees them shift into their pages → no dup/skip.
- **Updates** are the subtle part. We sort by `created_at`, which **never
  changes**. So updating a product (which only changes `updated_at`) does **not**
  move it in the result order. If we had sorted by `updated_at`, an update would
  yank the row to the top and the user would skip it. **Choosing an immutable
  sort key is what makes updates safe.**

This is proven empirically — see [Proving correctness](#proving-correctness).

### Why `id` as a tiebreaker

Bulk seeding (and real traffic) produces rows with identical `created_at`.
`ORDER BY created_at` alone is then non-deterministic — two rows could swap order
between requests, causing a dup or skip right at a page boundary. Adding `id`
makes every row's position **total and stable**.

---

## Database schema & indexes

```sql
CREATE TABLE products (
  id          BIGSERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  category    TEXT NOT NULL,
  price       NUMERIC(10,2) NOT NULL,            -- exact money, no float error
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_products_created_id
  ON products (created_at DESC, id DESC);                       -- browse all

CREATE INDEX idx_products_category_created_id
  ON products (category, created_at DESC, id DESC);             -- browse a category
```

**Why two indexes?** A category-filtered query needs to first find rows where
`category = 'rings'`, *then* return them newest-first. Index 2 has `category`
first, so Postgres seeks straight to the rings partition — already sorted by
`(created_at DESC, id DESC)`. Without it, that query is a full 200k-row scan + a
sort. (Full schema in [`scripts/schema.sql`](scripts/schema.sql).)

---

## API

Base path: `/api`

### `GET /api/products`
Browse products, newest first.

| Query param | Type | Default | Notes |
|---|---|---|---|
| `category` | string | — | optional filter |
| `cursor` | string | — | opaque token from a previous `nextCursor` |
| `limit` | int | 20 | clamped to 1–100 |

```jsonc
{
  "data": [
    { "id": "150231", "name": "Rings Product 482190", "category": "rings",
      "price": "4299.00", "created_at": "2025-...", "updated_at": "2025-..." }
  ],
  "nextCursor": "eyJjcmVhdGVkX2F0Ijoi...",   // null when no more pages
  "hasMore": true,
  "count": 20
}
```
Response header `X-Query-Time-Ms` reports the DB query time.
A malformed `cursor` returns **400** `{ "error": "Invalid cursor", "code": "BAD_CURSOR" }`.

### `GET /api/products/categories`
Distinct categories with counts (`[{ "category": "rings", "count": 75000 }, ...]`).
Sends `Cache-Control: public, max-age=300` — this list rarely changes but is read
on every filter render, so clients/CDNs can cache it instead of re-hitting the DB.

> All `/api/*` routes are rate-limited to 100 requests/minute per IP
> (`express-rate-limit`) so a public read API over 200k rows can't be trivially
> hammered.

### `GET /api/products/explain`
Runs `EXPLAIN ANALYZE` on the real paginated query and returns the plan — proves
index usage. On by default in development; off in production unless you set
`ENABLE_EXPLAIN=true` (so it can be turned on for a review without redeploying).

### `GET /api/health`
`{ "status": "ok", "db": "connected" }` — used by Render's health check.

#### Example
```bash
curl "http://localhost:3000/api/products?limit=5"
curl "http://localhost:3000/api/products?category=rings&limit=5"
curl "http://localhost:3000/api/products?cursor=<nextCursor-from-previous-call>"
```

---

## Seeding 200k rows fast

[`scripts/seed.js`](scripts/seed.js) builds **multi-row INSERTs of 5,000 rows
each** inside a single transaction:

```sql
INSERT INTO products (name, category, price, created_at)
VALUES ($1,$2,$3,$4), ($5,$6,$7,$8), ... ($19997,$19998,$19999,$20000);
```

~40 round-trips instead of 200,000. `created_at` is spread randomly across the
last 2 years so newest-first ordering is meaningful. Re-running truncates first,
so the dataset is reproducible at exactly 200,000 rows.

---

## Proving correctness

[`scripts/verify-consistency.js`](scripts/verify-consistency.js) is the proof of
requirement #2. It:

1. snapshots every product id that currently exists,
2. walks **every page** from the start,
3. partway through, injects the exact scenario from the brief — **50 inserts +
   50 updates** — where the updates hit rows the walker hasn't reached yet,
4. asserts: every snapshot row is returned **exactly once** (no duplicates, no
   misses).

It runs the test **twice** for contrast. Actual output against 200,000 rows on
Neon (the scenario: 50 inserts + 50 updates injected mid-walk):

```
[KEYSET (cursor) pagination]
  rows at snapshot : 200000
  rows returned    : 200000
  duplicates       : 0
  missed (existing): 0
  result           : PASS ✅ (no duplicates, no misses)

[OFFSET pagination (for contrast)]
  rows at snapshot : 200000
  rows returned    : 200050
  duplicates       : 50
  result           : FAIL ❌
```

Keyset passes; OFFSET returns 50 duplicates the moment rows are inserted (the 50
new rows shift the offset window) — which is exactly why this project uses keyset.

```bash
npm run verify
```

### Performance (`npm run benchmark`)

A 20-row page at increasing depth, best of 5 runs, against 200,000 rows on Neon
(real measured numbers — `npm run benchmark` prints both tables).

**Server-side execution time** (`EXPLAIN ANALYZE`, network excluded — the true
cost of each algorithm):

```
depth      | OFFSET (ms) | keyset (ms) | speedup
-----------|-------------|-------------|--------
0          |       0.065 |       0.068 |    1x
1000       |       1.047 |       0.058 |   18x
10000      |       7.842 |       0.073 |  107x
50000      |      33.574 |       0.073 |  460x
100000     |      68.305 |       0.075 |  911x
190000     |     139.438 |       0.074 | 1884x
```

Keyset is **flat at ~0.07 ms** no matter how deep you page; OFFSET grows linearly
because it walks and discards every skipped row. At depth 190k, keyset is ~1900x
cheaper on the server.

**End-to-end wall-clock** from my laptop in India to Neon's `us-east-1` (includes
network round-trip):

```
depth      | OFFSET (ms) | keyset (ms)
-----------|-------------|------------
0          |      304.14 |      307.09
10000      |      320.85 |      317.92
100000     |      373.96 |      317.49
190000     |      414.51 |      317.81
```

Here a ~300 ms network floor dominates, so keyset looks "only" flat while OFFSET
still visibly climbs to 414 ms. The server-side table above is the honest measure
of the algorithm; in production (app and DB in the same region) the wall-clock
numbers collapse toward the server-side ones.

---

## Run it locally

> No local Postgres needed — point `DATABASE_URL` at a free Neon database.

```bash
# 1. create a Neon project (neon.tech), copy the connection string
cp .env.example .env
#    edit .env -> DATABASE_URL=postgresql://...sslmode=require

npm install
npm run seed        # creates schema + 200k rows (~seconds)
npm run dev         # starts http://localhost:3000

npm run verify      # prove no-dup/no-skip under concurrent writes
npm run benchmark   # OFFSET vs keyset timings
```

---

## Deploy (Neon + Render, free, no card)

1. **Neon** → new project → copy the connection string.
2. Seed it once: `DATABASE_URL=<neon-url> npm run seed` → verify
   `SELECT COUNT(*) FROM products;` is `200000`.
3. **Render** → New → Web Service → connect this GitHub repo (a
   [`render.yaml`](render.yaml) is included).
   - Build: `npm install` · Start: `npm start` · Health check: `/api/health`
   - Env vars: `DATABASE_URL` = Neon string, `NODE_ENV` = `production`.
4. Open `https://<your-app>.onrender.com/` — the browse UI — and
   `…/api/health`.

> Free tiers sleep when idle; the first request after a nap is slow. Noted in
> "what I'd improve."

---

## Trade-offs & what I'd improve with more time

- **Random page jumps** ("go to page 137") aren't supported — keyset is
  next/prev only. That's the right trade for an infinite-scroll browse; offset
  would be needed for numbered pages, with its consistency cost.
- **Distributed rate limiting / caching.** The current rate limit and the
  `/categories` cache header live in-process — fine for one instance. Across
  several instances I'd move both to Redis (and put a CDN in front of
  `/categories`).
- **Validation library** (Zod) if the input surface grew. Right now the surface
  is three params, so the manual checks in `validate.js` (limit clamp, strict
  cursor decode, parameterized SQL) are enough and easier to read.
- **Persistent hosting** — free Render/Neon sleep when idle.
- **Read replicas / PgBouncer** in front of Neon if read traffic grew 100x.

---

## AI usage

I used AI on the boilerplate and caught a few things it got wrong (loop-based
seeding, an `updated_at` sort key that breaks consistency, an under-validated
cursor). Full breakdown in [`AI_USAGE.md`](AI_USAGE.md).

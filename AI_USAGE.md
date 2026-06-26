# How I used AI

AI was allowed for this task, so I used it — but only on the boilerplate, and I
made a point of being able to explain every line myself for the live round.
Here's the honest breakdown.

## What AI helped with
- **Scaffolding the plumbing**: the Express setup, the `cors`/`helmet`/rate-limit
  wiring, the `pg.Pool` config, and the rough shape of the seed script. Standard
  stuff I've written before — AI just typed it faster.
- **The bonus UI** (`public/index.html`). The brief says the UI isn't graded and
  may be AI-built, so I let AI generate it.
- **Sanity-checking the indexes**: I described my pagination query and had AI
  confirm the composite column order — `(created_at DESC, id DESC)` and
  `(category, created_at DESC, id DESC)`.
- **Wording** of parts of this README and these notes.

## What I designed and own (the parts I'll defend live)
- **Choosing keyset over OFFSET**, and *why* it's required for the consistency
  requirement — not just for speed.
- **The immutable-sort-key point**: sorting by `created_at` (not `updated_at`) is
  what keeps pagination correct under *updates*. This is the non-obvious bit and
  the one I most want to walk through.
- **The `id` tiebreaker** for rows that share a `created_at`.
- **The consistency proof** (`verify-consistency.js`): which invariant to assert
  (every snapshot row returned exactly once; brand-new rows may be absent) and
  the idea of running an OFFSET sweep next to it to actually *show* the bug.

## What AI got wrong that I caught
- **Seed speed**: the first draft inserted rows one at a time in a loop — exactly
  what the brief warns against. I rewrote it as batched multi-row INSERTs
  (5,000/statement) in a single transaction.
- **Cursor under-validation**: an early version decoded the cursor and trusted it.
  I hardened `decodeCursor` to check that `created_at` parses as a date and `id`
  is digits-only, returning a clean 400 instead of letting bad input near SQL.
- **`updated_at` as the sort key**: an initial suggestion ordered by "newest
  activity". That silently breaks consistency under updates — I switched to
  `created_at`, and that became a central design decision.
- **Float money**: a draft used a floating-point price column; I used
  `NUMERIC(10,2)` so money doesn't drift.

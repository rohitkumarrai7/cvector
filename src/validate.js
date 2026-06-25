// validate.js — input parsing/validation and cursor encode/decode.
//
// The cursor is the heart of keyset pagination. It is an OPAQUE token we hand to
// the client that encodes "the last row you saw" = { created_at, id }. The client
// sends it back to get the next page. We base64-encode the JSON so it survives in
// a URL and clients don't try to parse/tamper with its internals.

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

// Clamp the page size to a sane range. A client asking for limit=1000000 should
// not be able to make us build a huge response. Bad/missing input -> default.
export function parseLimit(raw) {
  const n = parseInt(raw, 10);
  if (Number.isNaN(n) || n < 1) return DEFAULT_LIMIT;
  return Math.min(n, MAX_LIMIT);
}

// Build the cursor for the last row of a page.
export function encodeCursor(createdAt, id) {
  // created_at comes back from pg as a Date; toISOString keeps full precision so
  // we can reconstruct the exact same comparison value on the next request.
  const payload = JSON.stringify({
    created_at: createdAt instanceof Date ? createdAt.toISOString() : createdAt,
    id: String(id),
  });
  return Buffer.from(payload, 'utf8').toString('base64url');
}

// Decode + validate a client-supplied cursor.
// Returns { created_at, id } on success, or null if the cursor is malformed.
// We never throw here and we never put raw cursor text into SQL — the decoded
// values are passed as parameterized query bindings.
export function decodeCursor(raw) {
  try {
    const json = Buffer.from(raw, 'base64url').toString('utf8');
    const obj = JSON.parse(json);
    if (!obj || typeof obj.created_at !== 'string' || typeof obj.id !== 'string') {
      return null;
    }
    // created_at must be a real timestamp; reject garbage like "abc".
    if (Number.isNaN(Date.parse(obj.created_at))) return null;
    // id is a BIGSERIAL (digits only).
    if (!/^\d+$/.test(obj.id)) return null;
    return { created_at: obj.created_at, id: obj.id };
  } catch {
    return null;
  }
}

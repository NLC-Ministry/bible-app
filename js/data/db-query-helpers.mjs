// 組 PostgREST 查詢的小工具：js/db.js 與後台專用的 js/data/admin-db.mjs 共用。
import { DEFAULT_PAGE_SIZE, isLastPage, normalizePageSize } from './pagination.mjs';

export function isUuid(value) {
  return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(String(value || ""));
}

export function quotePostgrestValue(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

// Supabase/PostgREST caps rows per request (the project's configured
// db.max_rows, commonly 1000; the nlc-data Edge Function clamps any .range()
// span to 1000 — 200 before #399 — see supabase/functions/nlc-data/index.ts).
// Pages advance by the rows actually received and only stop on an empty page
// or one shorter than the old 200 cap (js/data/pagination.mjs), so a 1000-row
// request against a not-yet-redeployed nlc-data still fetches everything.
// Any "fetch every row" query — e.g. the admin member directory — that
// doesn't paginate silently truncates once real data passes that cap, so
// counts/lists quietly stop growing instead of erroring. buildQuery must be
// a factory that returns a *fresh* query builder each call (chainable
// builders here are single-use), since .range() is appended per page.
//
// Every page is also ordered by a unique tie-breaker (#351), appended after
// whatever .order() the caller already set. Without a unique order, each
// page is a separate request that PostgreSQL may answer in a different row
// order (a different plan on another pooled connection, or rows moved by an
// UPDATE such as nlc-session touching profiles on every login), so pages
// overlap and some rows are never fetched — #348 showed 421 chapters coming
// back as 374/375/418. `orderBy` defaults to the primary key `id`; a table
// without an `id` column must pass its own unique key (reading_team_members:
// ["team_id", "user_id"]). scripts/paginated-stable-order.test.mjs enforces it.
export const READING_TEAM_MEMBERS_ORDER = ["team_id", "user_id"]; // composite PK, no id column
export async function fetchAllRows(buildQuery, { orderBy = ["id"], pageSize = DEFAULT_PAGE_SIZE } = {}) {
  const size = normalizePageSize(pageSize);
  const rows = [];
  let from = 0;
  while (true) {
    let query = buildQuery();
    if (typeof query.order === "function") {
      for (const column of orderBy) query = query.order(column, { ascending: true });
    }
    const { data, error } = await query.range(from, from + size - 1);
    if (error) return { data: rows, error };
    const page = data || [];
    rows.push(...page);
    if (isLastPage(page.length, size)) break;
    from += page.length;
  }
  return { data: rows, error: null };
}

// PostgREST encodes an `.in()` filter's values directly into the request
// URL (`id=in.(uuid,uuid,...)`). Once the church has accumulated enough
// reading_teams across every quarterly stage, an unbounded id list here can
// make that URL long enough to trip an HTTP/2 request-size limit somewhere
// in the path (Cloudflare/PostgREST/the Edge Runtime's own HTTP client) —
// surfacing as a bare "stream error … unspecific protocol error", not a
// normal Postgres error. Chunk the ids and merge results instead of sending
// one giant filter.
export async function fetchRowsInChunks(buildQueryForChunk, ids, chunkSize = 100) {
  const uniqueIds = Array.from(new Set(ids));
  const rows = [];
  for (let i = 0; i < uniqueIds.length; i += chunkSize) {
    const chunk = uniqueIds.slice(i, i + chunkSize);
    const { data, error } = await buildQueryForChunk(chunk);
    if (error) return { data: rows, error };
    rows.push(...(data || []));
  }
  return { data: rows, error: null };
}

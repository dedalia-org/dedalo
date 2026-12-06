# WC-2026-12-06-export-request-slot-share — a user holds at most one request-path export cursor, for at most an hour

- **Date:** 2026-12-06 (RC deep audit RCX-073; lane W11).
- **Why:** the selection slots are few (`max(1, floor(DB_POOL_MAX/4))` = 2 on a default pool) and
  `get_export_grid` (level 1, request path) had no per-user bound — `admitExportJob` covers the
  background lanes only. A request-path cursor lives as long as its NDJSON reader keeps pulling,
  and a line every < 15 min re-armed the consumer-idle window forever: one user could hold every
  slot and every other user's export answered `export.busy` (or, queued, waited) indefinitely.
- **Shape before:** any number of request-path cursors per user; lifetime unbounded while pulled.
- **Shape after:** (`src/diffusion/export/selection_cursor.ts`, admission `'refuse'` only — the
  background lane keeps its own per-user admission and no deadline)
  1. `EXPORT_REQUEST_SLOTS_PER_USER` = 1: the grid passes `owner` = the principal's user id; a
     second concurrent request-path open by the same user is refused `export.too_many_jobs`
     (429, retryable, `details.limit` 1) BEFORE the slot check, counted and taken in the same
     synchronous step as the slot (concurrent opens cannot both pass). The share is freed by the
     cursor's close (every release path).
  2. `EXPORT_REQUEST_CURSOR_MAX_MS` = 60 min absolute lifetime, separate from the idle window:
     past it the cursor closes and the next pull throws `export.consumer_idle`
     (`details.idle_s` 3600, message names the lifetime and the background export).
  3. `exportSelectionSlots()` also reports `requestOwners` (owners holding a request-path cursor).
- **Compatibility:** a second simultaneous streamed export by one user now answers 429 instead
  of running; a request-path stream longer than an hour is cut (use the background export).
- **Gates:** `test/unit/export_selection_cursor_native.test.ts` 6c (same user too_many_jobs
  before busy, other user meets the slot bound, close frees the share, requestOwners back to 0),
  6d (steadily pulled request cursor cut at its lifetime → consumer_idle, slot + share released;
  background cursor not cut), legs 6/12/12b/12c re-based (distinct users / requestOwners).
  Mutants red: share check off, lifetime off, grid without owner, lifetime on the queue lane,
  release without dropping the share.

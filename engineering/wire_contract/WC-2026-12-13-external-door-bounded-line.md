# WC-2026-12-13-external-door-bounded-line — the external door's line is bounded, a busy search degrades

- **Date:** 2026-12-13 (RC deep delta re-audit RCY-255, follow-up to RCX-227, lane C2).
- **Decision:** REMEDIATION §0 — bound WEIGHT, not count; every waiter queue of an outbound
  door is bounded in length and wait, honours its caller's stop, and holds no heavy payload.
- **Shape before:** `dd_external_api:search` past `DEDALO_EXTERNAL_MAX_CONCURRENCY` calls to
  one (service, origin) waited without limit — no length cap, no wait ceiling, no abort —
  and a search whose built URL was hundreds of KiB long was keyed, parsed and queued, then
  answered by the remote with 414 (a degraded `external.http_status` notice). There was no
  "busy" answer at all.
- **Shape after (TS):**
  - A search refused by the door's line (`rate.limited`, reason `queue_full` or
    `wait_exceeded`) answers the existing degradation envelope: `ok: true`,
    `data: { context: [], data: [] }`, ONE notice
    `{ code: "rate.limited", label_key: "error_rate_limited", retryable: true,
    details: { service, reason } }`, and `source_status` with `state: "unavailable"` — the
    same chip the record path shows.
  - A search whose built request URL is past `EXTERNAL_MAX_URL_CHARS` (8 KiB, raw or once
    percent-encoded) is refused as a caller error: 400 `request.budget_exceeded`,
    `details: { bound: "external_url", limit: 8192 }` (a POST body past 64 Ki characters:
    `bound: "external_body"`). Never keyed, parsed or queued.
  - A search whose client went away leaves the line (the HTTP request's signal rides
    `ApiRequestContext.clientSignal`); its response is never read.
  - Record reads (`component_external` values): a busy door makes the row `unavailable`
    (retryable) — the existing state, no new wire value.
- **Reason:** the unbounded line let one authenticated user park ~1–2 MB per request for as
  long as the line took and starve every user's external reads of the same service. A full
  line is a degraded SOURCE for the person at the search box (the widget discards a non-ok
  body, and an empty success with no notice reads as "no matches"), so it rides the
  degradation envelope; an over-long query is the request's own fault, so it is a 400.
- **Gate reconciliation:** `test/unit/external_slot_line_native.test.ts` (the busy envelope
  through the handler's failure mapper `searchFailed`, the weight refusal rethrown, every
  bound of the line). No parity fixture records a full line or an over-long search URL → no
  fixture change, no re-harvest.

## Addendum 2026-12-13 (review fold) — a stopped job's record read is not an engine bug

A stopped job's targets are dropped by `fetchExternalRows` (never started, or left in the
air). The component derivation (`component_external/value.ts fetchOwnRow`) read that absent
view as a broken facade contract — an untyped throw, logged "unexpected failure" once per
record of the stopping export. Now the absence under a stopped job is the typed stop every
external wait raises (`jobStoppedError('external_record')`) and the read degrades quietly to
`unavailable`; an absence with no stop is `internal.invariant` (still degraded, still loud).
Gate: `external_degradation_native` "a stopped job's read degrades QUIETLY" (no fetch, no
unexpected-failure line); mutant (quiet arm off) red. The file's untyped-throw entry leaves
the error_throw ratchet (1 → 0).

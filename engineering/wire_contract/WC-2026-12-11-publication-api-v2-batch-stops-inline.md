# WC-2026-12-11-publication-api-v2-batch-stops-inline — Publication API v2: /batch request stops are inline; the guard judges the routed path

- **Date:** 2026-12-11 (RC deep audit RCY-277 / RCY-272 / RCY-351, Phase C lane C6-V2).
- **Decision:** the `/batch` envelope keeps PER-QUERY ISOLATION for request stops too. A sub-query
  refused by the request's shared budgets — `413` `response-too-large`, `429`
  `request-budget-exceeded` — or past the request deadline (`504`) is an inline result with that
  status and its RFC 9457 `problem`; the envelope is `200` and the siblings keep their data. This is
  what the server always did; the published spec (`openapi.yaml` `/batch` → `'413'`, the "Response
  size" section) promised an envelope `413` it never sent, and is corrected. Chosen over "a stop fails
  the envelope" because a batch client must already read every result's `status` (an inline `404` is
  the documented norm) and the queries that fit are valid answers.
- **Shape before → after:**
  - **openapi `/batch`**: responses `200, 400, 413, 500` → `200, 400, 500`; the operation and the
    "Response size" section say stops arrive inline.
  - **when the stop happens (RCY-272)**: concurrent sub-queries' probes all compared against reads
    already RETURNED, so up to pool-size reads past the bound were sent before the first `413` → a
    probe reserves what it measured (`security/request-budget.ts` `reserveResult`), so the sub-query
    that would not fit beside an in-flight read is answered `413` without its read being sent.
  - **forbidden paths (RCY-351)**: judged on the raw text (`/x/../health`, `/./docs`,
    `/%2e/openapi.yaml` passed and ran the meta route; `//health` ran the API index) → judged on the
    path dispatch routes (one parse, `batch.service.ts` `routedBatchPath`, handed to dispatch);
    a path that leaves the origin is an inline `400`.
- **Compatibility:** the envelope status was already `200`; clients reading per-query `status` are
  unaffected. A sub-query spelled with dot segments that names a DATA route is routed as before.
- **Gate:** `publication/server_api/v2/tests/batch-contract.test.ts` (one read sent for two halves
  that only fit alone, inline `413` problem under a `200`, the openapi `/batch` item carries no `413`,
  every dot-segment/case/protocol-relative spelling of a meta route is an inline `400`). No parity
  gate covers v2; no fixture re-harvest.

## Addendum 2026-12-11 — an unparseable sub-query path (review-diff C6)

- **Before:** a sub-query path the URL parser rejects (`//[`, `//a b`, `//:99999`) passed the schema
  (it starts with `/`), and `new URL()` threw a TypeError out of `routedBatchPath`: the WHOLE batch
  answered `500 internal.unexpected`, the valid siblings included.
- **After:** it is that sub-query's inline `400` (`ValidationError`, "not a valid route"); the
  envelope stays `200` and the siblings are served.
- **Gate:** `publication/server_api/v2/tests/batch-contract.test.ts` 'an UNPARSEABLE path is that
  query's inline 400' (red on the unguarded parse).

## Addendum 2026-12-17 — Phase C re-audit (Z6: RCZ-172, RCZ-185)

- **One parse, routed as judged (RCZ-172).** `dispatch` parsed the routed pathname a SECOND time;
  dot-segment removal can leave a leading `//` (`/.//x/health`, `/x/..//y/docs`,
  `/%2e//y/openapi.yaml`), which that second parse read as protocol-relative (host `x`, path
  `/health`) and ran the meta route. Now `routedBatchPath` refuses a routed pathname starting with
  `//` (inline `400`, as any path leaving the origin), and the batch dispatches through
  `router.ts` `dispatchRouted(method, pathname, search)`, which routes the judged string AS IS.
- **The inline `504` is real (RCZ-185).** The response race (`middleware/timeout.ts`) wrapped
  `/batch` and, armed first at the same instant, answered an envelope `504` that discarded the
  siblings. `POST /batch` is now exempt from the response race (like MCP) and still runs inside the
  deadline scope; the body read and EVERY sub-query are raced against what is left of the deadline
  (`security/request-deadline.ts` `untilRequestDeadline`): a sub-query past it is an inline `504`
  problem, a body still arriving at it is the envelope's `504`. No statement is sent past the
  deadline (`db/pool.ts`, unchanged). The decision above now holds as written.
- Gates: `tests/batch-contract.test.ts` — the four `//` spellings (mutant: `//` refusal dropped → 4
  red), `dispatchRouted` routes `//x/health` to 404 (mutant: re-parse → red), `[fast, slow]` under a
  150 ms deadline → `200` + fast `200` with rows + slow inline `504` (mutant: no per-query race →
  red), the response race never answers `POST /batch` (mutant: exemption dropped → 2 red).

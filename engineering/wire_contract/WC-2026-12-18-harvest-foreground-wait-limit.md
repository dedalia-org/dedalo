# WC-2026-12-18-harvest-foreground-wait-limit — a person waits at most 30 s for a site's turn

- **Date:** 2026-12-18 (RC Phase C: RCZ-166, owner ruling 2026-12-18: "Limit people only, 30 s").
- **Doors:** every foreground tool call that fetches through the harvesting door
  (`src/core/harvest/pacing.ts` `acquireTurn`): the acquisition tools' `preview_url` and commits,
  `tool_import_rdf`, when the request does not ask for `background_running`.

## Shape before → after

| | Before | After |
|---|---|---|
| a foreground call queued behind other requests to the same site | waited as long as the queue lasted | after 30 s: `rate.limited` (429, retryable) |
| a foreground call whose site asks for a pause (`Crawl-delay`, `Retry-After`) that ends past the 30 s | slept the pause, up to 60 s | `rate.limited` at once, with a `Retry-After` header |
| a background job | waits its turn | unchanged: no limit |

The 30 s is one wait, queue and pause together, per request to the site. The request itself is not
in it. A refused call sends nothing, and its place is given back in order. It is a constant
(`MAX_FOREGROUND_WAIT_MS`), not a config key.

Where a tool reports a failed fetch per item (a lot's image), the same error appears in that item's
error body instead of failing the call.

`tool_import_rdf` gives each IRI 15 s, so it never slept such a pause: the wait ended at the deadline
as `tool.source_unavailable`. Now an IRI whose site asks for a pause that ends past the 30 s answers
`rate.limited` at once, as its entry in `errors`. A LINKED term so refused keeps its outcome: it is
not created and reads `not fetched — run again` in the report (`rdf_import_run.ts`
`MAY_ANSWER_NEXT_TIME`). When the IRI answered something that is not RDF and its `.rdf` form
gave no answer about the document (refused for the wait, cut by the 15 s, 408 / 429 / 5xx, a dropped
connection), THAT failure is reported: `rate.limited` or `tool.source_unavailable`. Before, the IRI's
own `harvest.unexpected_type` or 4xx was, and a linked term was created from its IRI alone for good.

Limits, stated:

- A term that needs both forms on a site whose `Crawl-delay` leaves no room for them in 15 s, or
  whose `.rdf` address answers 5xx every time, is not linked on any run, like any term that does not
  fit the IRI's deadline or whose site is out of service (WC-2026-10-01-rdf-ontology-import).
- A name that does not resolve, on either form, is NOT covered: it is `security.ssrf_blocked`, the
  same answer as a private address, because telling the two apart would let an editor probe internal
  names. A linked term met by a resolver failure is still created from its IRI alone, as before.

## Client

No client change: the acquisition tools' client runs previews and commits in the background, and
`rate.limited` already has its label.

## Fixture interaction (DEC-14b)

None: no parity fixture reaches the harvesting door. Gates:
`test/unit/harvest_foreground_abort_native.test.ts` (E), `harvest_door_native.test.ts`,
`tool_import_rdf.test.ts`.

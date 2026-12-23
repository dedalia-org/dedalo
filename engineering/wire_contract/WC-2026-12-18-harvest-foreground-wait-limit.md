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

2026-12-23 (RDA-408): three installation-wide limits that also answer `rate.limited`, at once, are a
person's only: 128 people queued on one site, 512 sites paced at once, 64 robots.txt reads in flight.
They used to refuse a background job too, against the line above, and a full robots table was
reported as `harvest.robots_unavailable`, the site's own failure.

2026-12-23 (RDA-408, owner decision "a per-person share of a harvest site's queue"): one person has at
most 5 places at once in one site's queue (`MAX_PLACES_PER_PERSON`), half the ten starts that fit in a
30 s wait at the 3 s floor. The rest of their requests wait in their own line, inside the same 30 s:
past it `rate.limited`, reason `wait_exceeded`. Before, one person's 128 requests refused everybody
else on that site. No request that would have been served in its 30 s is refused for it when its
person is alone on the site. Gate: `sec7_s3_wave7_harvest_ai_native` ("one person cannot fill a site's queue").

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
connection, a refused address), THAT failure is reported: `rate.limited`, `tool.source_unavailable`
or `security.ssrf_blocked`. Before, the IRI's
own `harvest.unexpected_type` or 4xx was, and a linked term was created from its IRI alone for good.

A LINKED term answered `security.ssrf_blocked` (owner ruling 2026-12-18: "Leave it for the next run")
was created from its IRI alone and never completed; now it is not created and reads
`not fetched — run again`. The code covers a name that does not resolve and a private address, and
the report is the same for both, text and code: telling them apart would let an editor probe internal
names. Unchanged: a 404, a page that is not RDF, a document too large and a robots.txt that says no
still create the term and link it by its IRI.

Limits, stated:

- A term that needs both forms on a site whose `Crawl-delay` leaves no room for them in 15 s, or
  whose `.rdf` address answers 5xx every time, is not linked on any run, like any term that does not
  fit the IRI's deadline or whose site is out of service (WC-2026-10-01-rdf-ontology-import).
- A term whose site no longer exists, or whose address is private, is never linked by an import: it
  has to be added by hand. The same goes for a live site that redirects the term, or its `.rdf`
  address, to such a host.

A fault on our side after a linked term was fetched (a database error while its fields are checked)
is no longer read as "not there" either: the IRI is refused whole in `errors[]` with that fault's own
code, nothing of it is written, and the next run completes it. Before, the term was created from its
IRI alone, noted `not fetched (<code>) — linked by its IRI only`.

## Client

No client change: the acquisition tools' client runs previews and commits in the background, and
`rate.limited` already has its label.

## Fixture interaction (DEC-14b)

None: no parity fixture reaches the harvesting door. Gates:
`test/unit/harvest_foreground_abort_native.test.ts` (E), `harvest_door_native.test.ts`,
`tool_import_rdf.test.ts`.

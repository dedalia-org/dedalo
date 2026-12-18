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

Where a tool reports a failed fetch per item (a lot's image, an RDF IRI), the same error appears in
that item's error body instead of failing the call.

## Client

No client change: the acquisition tools' client runs previews and commits in the background, and
`rate.limited` already has its label.

## Fixture interaction (DEC-14b)

None: no parity fixture reaches the harvesting door. Gates:
`test/unit/harvest_foreground_abort_native.test.ts` (E), `harvest_door_native.test.ts`.

# WC-2026-12-13-pin-reads-no-navigation — a single-record pin reads back no session navigation

- **Date:** 2026-12-13 (RC deep audit delta — lane C1: RCY-145).
- Code: `src/core/section/read.ts` (`readSectionRows`, the session read-back),
  `src/core/concepts/sqo.ts` (`isSingleRecordPin`, the one rule).

CLASS: the session-navigation read-back applied to a read that is not navigation. The STORE side
already excluded a single-record pin (WC-2026-11-09-start-deep-link-found-set-position); the
read-back side did not. Sites: `readSectionRows` (the one read-back). Callers that pin without
sending navigation keys: the MCP `dedalo_read_record` tool and the in-app agent (records_read.ts),
which sent `limit: 1` and no offset — the stored list offset / filter of the user was merged in and
the read answered empty or another record.

## Shape before → after

| Read | Before | After |
|---|---|---|
| section read, `session_save` on, one-locator `filter_by_locators` | absent navigation keys filled from the stored sqo (offset, filter, children_recursive …) | nothing read back: the pin reads exactly its record |
| any other section read with `session_save` on | read-back | unchanged |

## Gates

`test/unit/start_deep_link_navigation_native.test.ts` "RCY-145": stored found set at offset 2; a pin
read of the first record sending no offset → that record; control: a navigation read (no pin)
re-enters the stored offset. Mutant (pin exclusion removed) red.

## Addendum 2026-12-13 — every read-back key gated (review fold)

The gate pinned only `offset`; it now also stores a `filter` that excludes the pinned record — the
pin still answers its record, a navigation read re-enters the filter (control). Wire unchanged.

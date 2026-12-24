# WC-2026-12-23-coins-by-period-term-record-scope — get_coins_by_period names only terms the reader may see (RDA-012)

**Adopted:** 2026-12-23 · **Area:** component_info widget `get_coins_by_period`

> **Superseded 2026-12-24 for readers** by WC-2026-12-24-info-widgets-show-everything (owner ruling): a
> reader is given every term and every coin. What follows holds for a PUBLICATION only, judged for the
> account it runs as.

## Shape before (TS)

The widget returned the label, id and parent of every period term it counted. Only the grant on the
thesaurus SECTION was asked (SEC7-021), never the reader's record scope: a project-scoped user read
the names of terms outside their projects.

## Shape after (TS)

Every counted term, and every parent named beside it, passes the one record-scope predicate
(`scopeRecords`) before its label is read.

- A term withheld: its coins are counted under `?`, the key a coin with no period already uses.
- A readable term under a withheld parent: `parent: null`.
- The tree itself is read whole, as routing only: a coin's roll-up crosses a withheld level, and no
  coin the reader may see leaves the count (in the line of
  WC-2026-11-13-calculation-total-records-no-frontier).
- Unscoped readers (global administrators): unchanged.

A stored snapshot written when a scoped user saves carries that user's view, as it already did for coins.

## Gates

`info_widget_native` "a term outside the reader's record scope is never emitted (RDA-012)" (red on the
previous widget); `record_scope_doors_tripwire` (no option shape is open any more).

**Fixture interaction (DEC-14b):** none.

# WC-2026-12-16-client-column-identity — one column per identity; a many-row read has no edit column

- **Date:** 2026-12-16 (RC deep audit Phase C2 — lane Z3: RCZ-001, RCZ-005, RCZ-003, RCZ-020).
- **Decision:** the E2 request-weight law (class K1: the budget is charged at the inner fan-outs,
  not only at the doors).
- Code: `src/core/relations/request_config/from_rqo.ts` (`collapseRepeatedDdos`,
  `mergeColumnIdentities`, `ModeJudge`), `src/core/section/read.ts` (`readsOneRow`).

## Shape before (TS, RCY-002/004)

Only VERBATIM copies of a client ddo collapsed. A copy that differed by one byte — another
`view`, `limit`, `label`, a junk key, the parent spelled `'self'` instead of the element tipo, the
`section_tipo` as a string instead of a one-item array — was a separate column: each emitted the
record's full value again, per row, with no weight charge. One read could repeat one heavy
column (an inverse backlink scan) thousands of times.

The mode judge (WC-2026-12-13-client-column-mode) kept a client column's `edit` on a
COMPONENT-sourced edit read, which is not clamped to one row: every row of up to the client page
ceiling shipped the column's full select datalist.

## Shape after (TS)

| Client map | Before | After |
|---|---|---|
| two ddos with the same (tipo, parent, section_tipo, mode) as sent | 2 columns if any other key differs | 1 column, the FIRST copy (its view, label, limit…) |
| the same column with parent `'self'` and parent = the element tipo | 2 columns | 1 column |
| the same column naming its sections in different spellings / subsets | one column per spelling | 1 column, the sections UNIONED |
| a direct `edit` column of a section edit read of ONE row (`limit` absent or 1) | `edit` | `edit` |
| a direct `edit` column of a component-sourced edit read of MANY rows | `edit` (datalist per row) | `list` |
| a ddo deeper than the request's ddo depth cap (`MAX_DDO_DEPTH`) | judged up its whole chain | `list` |

Distinct columns are untouched: two ddos that differ in tipo, in a parent that is not the
element, or in the judged mode stay two columns. The collapse runs twice — on the raw map before
any work, and on the judged map after the mode judge (a junk mode judged to `list` merges with the
`list` copy).

## Reason

The client asks for a column once; a repeated copy is never what the UI draws (the client
deduplicates its own map before sending). A repeated column's only effect was weight the budget
did not see. An `edit` column's datalist is for one record's editor; a many-row read draws list
cells.

## Gate reconciliation

`test/unit/request_inner_fanout_native.test.ts` (RCZ-001/005: 1 000 varied copies → one column,
the first copy's view; section spellings → one column with the union; distinct parents → two;
RCZ-003: linear judge, depth cap; RCZ-020: from_rqo `manyRows` and the read-level component
edit read, limit 5 → `list`, limit 1 → `edit`).
`test/unit/request_fanout_linear_native.test.ts` VERBATIM leg now an identity leg (1 column).
`test/unit/request_config_from_rqo.test.ts`: consolidation / source-array / every-listed legs use
distinct tipos where they meant distinct columns.

**Fixture interaction (DEC-14b):** none. No frozen parity fixture carries a repeated client
column or a component-sourced many-row edit read; no re-harvest (impossible by definition).

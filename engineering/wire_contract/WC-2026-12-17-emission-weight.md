# WC-2026-12-17-emission-weight — every emitted item is charged by its weight; a backlink scan before it runs

- **Date:** 2026-12-17 (RC deep audit Phase C2 — lane Z3: RCZ-001 / RCZ-005 remainder, owner ruling 2026-12-17).
- Code: `src/core/resolve/emission_budget.ts` (`chargeEmissionWeight`, `estimatedJsonBytes`,
  `emissionBytesPerUnit`); `src/core/resolve/component_data.ts` `armEmissionBudget` (the armed
  `push` charges); `src/core/components/component_inverse/emit.ts` `boundedInverseEntries`
  (`INVERSE_SCAN_UNITS`). Config key `SERVER_REQUEST_EMIT_BYTES_PER_UNIT`
  (`src/config/catalog/server.ts`).
- Related: WC-2026-12-06-emission-budget (the item COUNT), WC-2026-12-16-client-column-identity
  (one column per identity).

## Shape before

A response was bounded in item COUNT (200 000), not in WEIGHT. Distinct heavy columns (a
1 MB transcript, a select's whole datalist, a 500-locator backlink page) times rows stayed
far under the count while the body grew to gigabytes, and every backlink scan ran for free.

## Shape after

Each item entering a response is charged to the request work budget
(`SERVER_REQUEST_WORK_UNITS`) at `ceil(estimated JSON bytes / SERVER_REQUEST_EMIT_BYTES_PER_UNIT)`
units, at least 1, at site `emission.weight`. A bounded backlink scan is charged
`INVERSE_SCAN_UNITS` (3) before its statements run, at site `inverse.scan`. Past the budget the
read fails `request.budget_exceeded` (bound `work`, hint naming `SERVER_REQUEST_WORK_UNITS`)
WHILE it is emitted; nothing partial is served. The data items of one response therefore weigh
at most `SERVER_REQUEST_WORK_UNITS × SERVER_REQUEST_EMIT_BYTES_PER_UNIT` bytes. The weight is the
UTF-8 size of values and keys plus JSON punctuation. JSON escapes, the context and the envelope
are not counted: it is a weight, not a wire size. An item is weighed only up to the remaining
budget (a refusal costs the remainder, not the item). Outside a request budget (diffusion, a
background export, RAG embedding) nothing is charged and no item is walked.

## Default — owner ruling 2026-12-17: 128

`SERVER_REQUEST_EMIT_BYTES_PER_UNIT` defaults to **128** (owner ruling 2026-12-17; Z3 had proposed
64). At the default 1,000,000-unit budget, the data items of one response weigh at most about
128 MB. Derivation from the per-request budget, on measurements of a copy of a real installation
(units at 128):

| Read | Weight | Units | Share |
|---|---|---|---|
| edit, one record | 0.2–0.5 MB | ≤ ~800 | < 0.1% |
| list, 1000 rows | 1.3–9 MB | ≤ ~76 000 | ≤ 8% |
| list, 1000 rows × every column (57- / 145-column sections) | 21–32 MB | ≤ ~265 000 | ≤ 27% |

The widest legitimate read passes with ~3.7× headroom. A read that multiplies distinct heavy
columns is refused before it passes ~128 MB.

## Keys a client can no longer send (effectively)

A read whose data items weigh more than the budget buys (above).

## Gates

`test/unit/request_inner_fanout_native.test.ts` — RCZ-001/005 weight describe (a scratch test3
record, 4 text_areas × 256 KB): the estimate is the JSON size within 2%; a read is charged at least
its bytes / bytes-per-unit (1 column costs under half of 4); at half the full charge the 4-column
read is refused at `emission.weight`, having charged under 90% of the full read (refused as the
items enter, never after the build), while 1 column passes; a backlink scan under
`INVERSE_SCAN_UNITS` is refused before `findInverseReferenceLocatorsBounded` runs.
`test/unit/request_budget_native.test.ts` — census rows for both sites. Mutants (measured): no
weight charge → 2 red; no scan pre-charge → 1 red; estimator ignoring string length → 2 red;
walk stopped at 0 bytes → 2 red.

**Fixture interaction (DEC-14b):** none. Every frozen read is far under the budget; no re-harvest.

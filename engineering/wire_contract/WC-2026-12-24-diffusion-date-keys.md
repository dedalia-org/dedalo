# WC-2026-12-24-diffusion-date-keys — `keys` of the date parsers picks stored dates by position

- **Date:** 2026-12-24 (RC deep audit, Phase C2: RDA-880).
- **Code:** `src/diffusion/parsers/parser_date.ts` (`pickPositions`), `src/diffusion/parsers/types.ts`
  (`ValueMeta.entryIndex`), `src/diffusion/resolve/default_value.ts` (`component_date`).

The resolver hands over one atom per stored date, and `keys` read positions inside one atom: every date was number 0.
Each atom now carries its stored position; the positions count inside one component of one record.

| `string_date` on a record with 2020-01-01 and 2021-06-15 | Before | After |
|---|---|---|
| default, `keys: [0]` | `2020-01-01 | 2021-06-15` | `2020-01-01` |
| `keys: [1]` | no value | `2021-06-15` |
| `keys: [0, 1]` | `2020-01-01 | 2021-06-15` | `2020-01-01, 2021-06-15` (`fields_separator`) |
| two linked records | every date of both | the picked dates of each, joined by `records_separator` |
| a record with ONE date | that date | unchanged |

`unix_timestamp` follows the same rule, and so does `select_keys` over the dates it receives. In `string_date` and
`unix_timestamp` the position is the stored date's, whatever `select` names: `select: ["end"], keys: [1]` is the
end of the SECOND date, not the end of a single range. After a step that changes the list, `keys` counts what that step left: `get_tail` then `keys: [0]` is the
second stored date, a `merge` without columns gives one list whose dates are the positions, and `select_properties`
drops the dates without the selected part: with a first date that has only an end, `select: ["start"]` then `keys: [0]`
is the second stored date, also with `get_first` or `get_tail` in between (RDF-36).
`parser_date::default` has no `keys` and still publishes every date.

Gates: `test/unit/diffusion_datum_replay.test.ts` (the RDA-880 describe, with the RDF-36 cases; red on the previous engine).
No frozen fixture holds a record with two dates.

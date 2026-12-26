# WC-2026-12-22-fixed-filter-withheld-clause — a `fixed_filter` whose value the reader may not read keeps its clause, matching nothing

- **Date:** 2026-12-22 (Phase C2 re-audit, G1-R1-read-acl-chain-2, a regression of SEC7-084,
  d2c48914e6).
- **Decision:** DEC-12 (gated: `test/unit/fixed_filter_expansion_native.test.ts` "a withheld
  value", `test/unit/datalist_record_filter_native.test.ts`).
- **Code:** `src/core/relations/request_config/filters.ts` (`expandFixedFilter`,
  `FixedFilterAudience`), `src/core/relations/datalist.ts`,
  `src/core/relations/component_data_walk.ts` (`principalMayReadComponent`).

SEC7-084 stopped `request_config[].sqo.fixed_filter` from disclosing values the reader may not
read, by dropping the clause with its value. A picker without its clause offers the whole section.

## Shape before → after

| The expansion | Before (SEC7-084) | After |
|---|---|---|
| `component_data`, `hierarchy_terms`: every value withheld | no group | the group, holding only `{q: '0', path: [{component_tipo: 'section_id', …}]}`: no record has id 0 |
| part of the values withheld | the readable values | the readable values + that clause (`$or`: they still narrow; `$and`: nothing matches) |
| withheld under a negating operator | the operator over what was left | `{$and: [<that clause>]}` |
| nothing withheld, or the record holds no value | unchanged | unchanged |

A withheld value itself is still never emitted. The option list of a select is narrowed on the
SERVER with the values as stored, so a reader without a grant on the filter's source gets the list
this record allows; nothing of the clause is sent.

## Gate reconciliation

TS-only: no parity fixture replays a reader without the grant; no fixture change.

**Addendum 2026-12-23 (RDA-154):** an EMPTY id list matches no record: a `hierarchy_terms` term with no child (or none
in the reader's scope), and a `component_data` value with `search_section_id: true` on a record that holds no link. Both
emitted `q: ''`, which the search reads as "no condition", so the picker offered the whole section. A `component_data`
value without `search_section_id` still adds no clause when the record holds no value (table above, last row). Gate:
`fixed_filter_expansion_native`.

**Addendum 2026-12-23 (RDA-632):** NO owner record is not a record without a link. With no record to narrow by (a null
id, row 0, a client token such as `search_1`) a `component_data` value adds no clause, `search_section_id: true`
included, so a search panel's field lists the vocabulary. It listed nothing. Gate: `datalist_record_filter_native`.

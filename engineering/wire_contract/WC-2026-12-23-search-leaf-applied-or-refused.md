# WC-2026-12-23-search-leaf-applied-or-refused — a filter leaf is applied, or the search is refused (RDA-021/030/031/038/040/043)

**Adopted:** 2026-12-23 · **Area:** SQO filters (every builder family, shallow and deep), Time
Machine component search, the MCP typed filter and find_or_create

## Shape before (TS)

A builder with no clause for a leaf returned `false` and the leaf vanished: under `$and` the answer
was the whole section, unmarked, in the list, the count, an export or a bulk tool.

- The panel's `"only_operator"` placeholder was a value outside the relation family: number `*` with it
  answered `= 0`, email / IRI / JSON answered nothing.
- `q_split` cut the term of `=`, `==`, `!=` and a literal: a value of several words was never found.
- `date_mode` period took calendar bounds: 45 days or 18 months dropped the leaf; every operator read as `=`.
- `date_mode` range ignored a typed `end`; alone, it dropped the leaf.
- MCP `eq` / `empty` / `not_empty` were glued to the value: dropped on a date and a relation_index;
  `eq` on a number compared with 0. find_or_create returned some other record.
- `!*` on a relation or a date, and `!==` on a relation, left out the records whose whole column is NULL.

## Shape after (TS)

- One law, `src/core/search/leaf_law.ts`: a leaf that asks something is applied, or the search is refused
  (`search.invalid_sqo`, 400). A leaf with content and no `path` / component, and a group operator whose
  value is not a list, are refused too.
- Contribute nothing, as before: an empty input (owner C41), text that is no date on a date field with no
  `q_operator` (RCZ-100), a yearless date on a `timestamp` column
  (WC-2026-08-09-tm-date-search-yearless-q-drops), a malformed legacy function key (WC-012).
- Text with no digit on a record id and no `q_operator`: matches no record.
- `"only_operator"` is no value in every family, in `conform.ts` and in `tm_filter.ts`.
- `=`, `==`, `!=`, `!!`, a literal and a wildcard keep the whole term under `q_split`; free words and `-` split.
- Period: independent integer fields, compared by the operator asked, on the seconds the save stamps.
- Range: start + end = overlap; end alone = the range starts no later than it; end alone with a
  directional operator = compared with the stored end; a directional operator with both = refused.
- A date value in a container the mode does not read, a month 13, a day with no month: refused.
- Number `==5` is `=5`.
- `!*` / `!==` answer the NULL-column records.
- MCP: the operator travels in `q_operator` in the field family's spelling. A number field given text is
  `request.invalid`; `dedalo_search_section` reads its query the same way.
- MCP scalar writes store the model's own shape: a date text becomes `{start:{…}}`, a numeric text a
  number, an IRI text `{iri}`. A date text used to be stored as `{value:"1933"}`, which no search finds.

## Gates

`search_deep_semantics_native` (every family × operator; what is refused; the kept rulings; whole-term
operators, shallow and over a hop), `search_date_and_ancestors_native` (period and range on rows stamped by
the save door), `tm_filter`, `mcp_discovery` (op × field kind), `mcp_find_or_create_race_native` (number, date),
`builder_shallow_snapshot` (named, counted rewrites; the fixture is unchanged).

**Fixture interaction (DEC-14b):** none known; no fixture was edited.

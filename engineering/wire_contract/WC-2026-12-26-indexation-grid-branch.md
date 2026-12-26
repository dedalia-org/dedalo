# WC-2026-12-26-indexation-grid-branch — the indexations of a whole branch are asked for by naming its root, and the list's total counts its rows

- **Date:** 2026-12-26.
- **Decision:** owner (`PRE_RC1_SEVEN_ITEMS` item 1) and the owner's rule that inverse relations are always
  complete (every pointer and the full total are shown; only content is withheld). Amends
  WC-2026-11-10-indexation-grid-read-door (its LOCATOR SWAP addendum, and what `withheld_rows` counts).
  Code: `src/core/relations/term_branch.ts` (`termBranch`), `src/core/api/handlers/core_read_gates.ts`
  (`gateIndexationTerms`), `src/core/api/handlers/dd_core_api/count.ts` (`countIndexationGrid`),
  `src/core/section/indexation_grid.ts` (`countIndexationRows`, `rowsOfReadableTerms`).

## 1. The branch is named by its root

- **Shape before (PHP and TS):** a click on the recursive badge read the descendants of the term in the
  client and sent every one as an entry of `sqo.filter_by_locators`. A request holds 2,048 entries, so
  a larger branch was refused with `request.invalid_rqo`. `sqo.children_recursive` was accepted at
  these two doors and read by nothing.
- **Shape after (TS):** additive. `get_indexation_grid`, and `count` with `sqo.mode: 'related'`, read
  `sqo.children_recursive: true`: `filter_by_locators` holds ONE locator, the term of `source`, and the
  server expands it with the function the badge counts with. The key travels in the SQO, so the next
  page, the section filter and the total ask for the same branch.
- **The client value:** a real boolean (the parse door refuses another type with `request.invalid_rqo`,
  the handler with `search.invalid_sqo`). No term, two or more, or a term other than the source's:
  `search.invalid_sqo`, 400.
- **What a client sees differently:** descendants in ANOTHER section than the root's are now in the
  list; the client's read asked for the root's section only, while the badge counted them.

## 2. The total counts rows

- **Shape before (TS):** a page is a window over POINTERS (one row per locator), and its total counted
  RECORDS, scoped to the caller: the direct badge passed its own record count, and after a section filter
  (or from the recursive badge) `count` answered the records pointing at the terms by ANY relation. The
  paginator turns `ceil(total / limit)` pages, so rows were out of reach: 100 records pointing three
  times each were 300 rows behind one page of 200. Unreadable rows first in the order hid readable ones.
- **Shape after (TS):** additive. `count` with `sqo.mode: 'related'` and `sqo.breakdown: true` answers
  `{ total }`, the number of pointers the pages of the list are cut from: same terms, same relation, same
  sections, same gate, UNSCOPED like the page's window and the badge. `children_recursive: true` implies
  it. Both need `source.section_tipo`, `section_id` and `tipo`: `request.invalid_source`, 400.
  `group_by` is not read. `breakdown` was accepted and read by nothing.
- **The client:** `dd_grid.get_total` sends `breakdown: true` for a `get_indexation_grid` list, and the
  direct badge no longer passes its record count as the total.

## 3. What is withheld is counted

- The root (and every listed term) passes the gate as before: section grant and record scope, else 403
  `perm.denied`. The branch below it is expanded unscoped.
- `withheld_rows` counts EVERY pointer of the page that permissions leave out, with the
  `perm.out_of_scope` notice: its term is not readable (new: only a branch can hold one), its
  section_top group is out of scope (new: these rows were dropped without a word), its record is out of
  scope, or its quote is refused. Nothing else of such a row is sent, and nothing of its term.
- Rows of out-of-scope groups were left uncounted because the count would tell that they exist. The badge
  already tells it, and now the total does; a silent page would only leave the user before an empty list.
- A row whose section has no `indexation_list` is not a permission matter: it is not drawn, it is logged,
  and it is not in `withheld_rows` (unchanged).

## Unchanged

The list form of the page (`children_recursive` absent, `false` or `null`), its gate and the 2,048 cap; a
related `count` with neither key (records, scoped to the caller: `relation_list` and older clients); the
badge (records, unscoped, WC-2026-11-11).

## Cost

The branch is charged to the request budget at each door (`term_branch.terms`). The entry filter of a
many-target question is a key lookup (`related_locator_clauses.ts`); it was planned as a join of every
pointer with every term.

## Gate reconciliation

No fixture edit (no frozen interaction carries either key at these doors). Gates:
`test/unit/indexation_branch_native.test.ts` (leg *g* turns the pages as `paginator.js` does),
`client/dedalo/test/client/js/test_ts_sibling_order.js` (*the recursive badge names its term*, *both
badges: turning the pages*, *a section unchecked, then the pages*).

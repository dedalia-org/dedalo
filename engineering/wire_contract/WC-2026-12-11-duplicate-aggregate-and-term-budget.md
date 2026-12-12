# WC-2026-12-11-duplicate-aggregate-and-term-budget — '!!' sees only the caller's records, whatever the spelling; a search's size is bounded

- **Date:** 2026-12-11 (RC delta re-audit Phase C, workstream C3; RCY-034, RCY-035, RCY-036,
  RCY-037; closes the RCX-281 class: a leaf keyed on the client-declared path section).
- Code: `src/core/search/conform.ts` (`duplicateAggregateOpts` per ROW section,
  `rowSectionPredicates`, `isDuplicateLeaf`, `DUPLICATE_AGGREGATE_UNITS`, `recordScoped`),
  `src/core/search/builders/types.ts` (`aggAclClause` invariant, `aggUnrestricted`),
  `src/core/search/builders/{builder_string,builder_json}.ts`, `src/core/search/hop_scope.ts`
  (`renderGroups` exported), `src/core/search/params.ts` (`substituteUsed`,
  `MAX_STATEMENT_PARAMS`), `src/core/concepts/sqo.ts` (`assertSearchTermBudget`),
  `src/core/concepts/scalar_bounds.ts` (`searchTermsPerSqo`).
- Related: WC-2026-12-11-request-weight-budget (the work budget the '!!' leaf charges),
  WC-2026-12-11-search-bounds-and-identity.

## Shape before

- A `q_split` string leaf dropped its builder options on the token recursion, and `isDuplicateLeaf`
  saw only a LEADING `!!`: `"<value> !!"` rendered the '!!' aggregate over every record of the
  table. A non-admin learned that a value they can see is duplicated in a record they cannot see,
  in another project.
- The '!!' record predicate was keyed on the client-declared `path[0].section_tipo` (and judged on
  the first UNION table). Declaring a section exempt from the projects filter, or none, removed
  the restriction: the same cross-project oracle.
- Each '!!' leaf is a full-table aggregate and was uncharged: a ~1 MB body held ~12 000 of them.
  A hop-ACL token map shared by every leaf was scanned per leaf (`substituteUsed` was O(map ×
  sentence)): seconds of blocked event loop.
- The term cap was per leaf only (256 words): a ~1 MB body fanned out to ~365 000 fragments and
  ~68 M characters of SQL. The statement's bound values had no cap below the driver's.

## Shape after

1. Every token of a `q_split` leaf carries the builder options. Any `!!` in a leaf makes it a
   duplicate leaf.
2. The '!!' aggregate is restricted per ROW section: for each main section (shallow) or admitted
   hop section (deep), that section's record predicate on its own table, over `m2`, grouped
   `(m2.section_tipo IN (…) AND (pred)) OR …`. The declared path section plays no part. Each
   caller gets an explicit decision: a global admin, whose predicates are all empty, gets
   `aggUnrestricted`. A '!!' fragment rendered for a principal with neither decision is
   `internal.invariant`, not an unrestricted aggregate.
3. Each '!!' leaf charges `DUPLICATE_AGGREGATE_UNITS` (10 000) to the request work budget before
   it is built (`search.duplicate_aggregate`). Under the default budget that allows 100 per
   request; past it the request is refused with `request.budget_exceeded` (bound `work`).
4. `substituteUsed` reads the tokens off the sentence: O(sentence) per leaf. Placeholders are now
   numbered in sentence order. That is internal SQL only and changes no wire value.
5. A client SQO whose filter renders more than 1 024 search terms is refused at the sanitize walk
   with `search.invalid_sqo`. Each leaf counts as 1 term, and a `q_split` leaf as 1 per word.
   A statement binding more than 32 768 values is refused the same way.

Gates: `test/unit/scope_records_native.test.ts` §C (RCY-034/035/036),
`test/unit/search_bounds_linear_native.test.ts` (RCY-036 linear `substituteUsed`, RCY-037 term
budget + param cap), `test/unit/request_budget_native.test.ts` leg 6 (the charge site).

## Addendum 2026-12-11 (same day) — review of 5f1205314d

- Point 1 restated. A leaf is read with the BUILDERS' own unit view (`deepUnits`: a `q_split`
  string leaf is one unit per token, its `q_operator` glued to each). A unit whose effective
  string STARTS with `!!` renders one aggregate. Before, any `!!` substring made a leaf a
  duplicate leaf: a literal `a!!b` was charged 10 000 units and rendered none, and
  `q_operator '!'` + token `!x` (a `!!x` unit) reached the builder undecided and answered 500
  `internal.invariant`. Now it is decided and restricted.
- Point 3 restated. The charge is per rendered aggregate: a `q_split` leaf of five `!!` tokens is
  charged five times.
- Point 5 restated. The term budget counts what the builders render. `q` is normalised by the
  builders' own normaliser (`extractNormalizedQ`, now in `src/core/concepts/search_terms.ts`
  with the word split), so `q: ["…"]`, `{value: "…"}` and `[{value: "…"}]` count their words.
  Before, they counted 1 each and fanned out to 256. Nodes are classed as `conformFilter` classes
  them: an object naming `$and/$or/$not/$nand/$nor` counts its operands only, so a stray `q`
  beside them no longer hides the subtree. A `referenced_by` leaf's source filter is counted too.
  A node naming several operator keys counts the FIRST (Object.keys order), the only one
  `conformFilter` renders; both read ONE operator set (`FILTER_BOOLEAN_OPERATORS`, concepts/sqo.ts).
- `NamedTokenCollector` refuses a prefix outside the grammar `substituteUsed` reads tokens back
  by (`internal.invariant`). The scan resumes one character on after a look-alike that is no
  token (`t_ab12_` before a real `_ACL1_`). Internal SQL only.
- Gate reconciliation: no frozen fixture changes. The harvested '!!' interactions ran as a
  global admin, whose aggregate renders `aggUnrestricted`, byte-identical. No parity gate
  absorbs anything, and no re-harvest is needed.
- Gates (added): `scope_records_native` §C
  - multi-main both orders, and deep over the hop's admitted sections, each with a root control;
  - the `'!' + '!x'` token, with a charge control;
  - a literal `!!` inside a word is charged nothing;
  - the wiring leg: `recordScoped` reaches the builders for a caller and not for an internal search;
  - a per-token charge leg.

  `builder_shallow_snapshot`: the `aggAclClause` invariant (DB-free).
  `search_bounds_linear_native`: the three `q` shapes, a stray `q`, the `referenced_by` source,
  the real prefix families round-tripping, and a prefix refusal.

## Addendum 2026-12-13 — every operator key counted; the relation_targets source budgeted (review of 2a586a4304)

- Point 5 restated again. "Counts the FIRST operator key" counted a tree that is not the one
  rendered: the counter read the client's key order, but sanitize returns the SCHEMA-parsed tree,
  whose node union keeps `$and` over `$or` whatever the wire order, and whose passthrough leaf keeps
  a nested `$nand`/`$nor`/`$not` in client order. `{$or:[1 leaf], $and:[5 leaves × 256 words]}`
  counted 256 and rendered 1 280. Now a node naming several operator keys counts the operands of
  EVERY one: an upper bound, whichever key a later stage renders. A legitimate client sends one
  operator per node, so no shipped request counts differently. A stray `q` beside an operator still
  counts nothing.
- The relation_targets door (`sanitizeClientReferencedBySource`) applies the same budget to its
  source filter (it had none): past 1 024 terms, `search.invalid_sqo`.
- Gates (added, `search_bounds_linear_native`): two keys in both wire orders (each operand over the
  cap refused, 2 + 2 admitted), nested passthrough operator pairs, the relation_targets source, and an
  OUTCOME leg — the assembler renders the reopening shape as 1 280 terms, and the door refuses it
  typed. Mutants red: first key only (4 legs), relation_targets budget dropped (1 leg).

## Addendum 2026-12-13 (2) — a `__proto__` key is refused (review of 2fd943d48e)

- The previous addendum's "an upper bound, whichever key renders" did not hold. A JSON own key
  `__proto__` (JSON.parse keeps it own, and so does `structuredClone`) was ASSIGNED to the stripped
  node by the server-only strip, which set the node's PROTOTYPE. Every own-key reader (the term
  budget, the referenced_by walk, conformFilter) then saw a leaf, but zod read `$and` through the
  prototype and emitted it. The rendered tree held a subtree nothing had counted: 1 280 terms past
  a count of 2. The main read could reach it through a `referenced_by` source (passthrough), and so
  could the options-bag SQOs (tools, MCP `raw_sqo`) and the relation_targets source.
- Now the strip (`stripServerOnlyKeysRecursive`, which every client SQO and source passes) refuses
  any key named `__proto__`, anywhere in the tree, with `search.invalid_sqo`. It refuses by name,
  not by size. No SQO key has that name. With no inherited keys left, the stripped tree the counter
  reads has the same keys as the tree the schema renders, so the upper bound holds again.
- Gates (added, `search_bounds_linear_native`): `__proto__` at the top level, nested, inside a
  `referenced_by` source, and in the relation_targets source, all refused, plus a one-leaf payload
  under it. An OUTCOME leg renders the assigned shape as 1 280 terms through the assembler, and the
  door refuses it. Mutant (refusal off): 2 legs red.

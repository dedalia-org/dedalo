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

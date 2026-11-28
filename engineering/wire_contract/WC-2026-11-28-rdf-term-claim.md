# WC-2026-11-28-rdf-term-claim — an RDF import claims its terms' identifiers under lock before it creates

- **Date:** 2026-11-28 (RC delta audit, RCD-22 sibling in `tool_import_rdf`).
- **Decision:** DEC-12 (native gate in the same commit). No owner decision needed: the change
  applies the identity law of WC-2026-11-28-import-identifier-claim (one identifier names one
  record) to the RDF executor; no new refusal code, no new report field.

## Shape before (TS)

`rdf_import_execute.ts` `findOrCreate` matched a linked term by its own identifier, then by its
equivalents (`matchTerm`), with a plain search and NO lock, and on "none" CREATED the term. Two
imports linking one new term at once both saw "none" and both created: two records holding one
IRI, and every later lookup of it answered `resource.conflict` until a human merged them.

## Shape after (TS)

FIRST in each IRI's transaction, before any op, `claimTermIdentifiers` takes
`acquireValueClaimLock(section, match component, value)` for every identifier every
`find_or_create` of the plan names — its own, each `match_equivalents` value, and the http/https
twin of each — deduplicated, in ONE sorted order (so two runs naming the same terms in different
orders never deadlock). The lookup runs under the claims: a term a concurrent import is creating
is waited on, then FOUND and linked (`report.created` does not list it), never created twice.
Same key space as the MARC21/Zotero claim, so those importers and the RDF one serialise on a
shared section/component/value. Report shapes are unchanged; only which bucket a racing term
lands in (linked instead of created).

## Gate reconciliation

- `test/unit/rdf_import_term_claim_native.test.ts` (new, suite DB, test3 / test140): a run waits
  on a concurrent claimant of the own identifier, of an equivalent, of the http/https twin, then
  links its record (no create); claims are taken before any op in sorted order (blocked on the
  first, the later claim is free and nothing is born); two concurrent runs linking one new term
  leave one record linked by both; two runs naming two new terms in opposite orders finish with
  no deadlock and one record each. No parity gate is affected; no re-harvest.

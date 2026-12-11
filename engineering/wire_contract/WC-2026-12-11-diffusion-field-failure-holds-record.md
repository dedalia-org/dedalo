# WC-2026-12-11-diffusion-field-failure-holds-record — a field that fails to resolve holds its record back

- **Date:** 2026-12-11 (RC deep audit RCY-091 / RCX-059; lane C6-RESOLVE).
- Code: `src/diffusion/resolve/resolver.ts` (`processRecord`, `processRdfRecord`,
  `heldBackOnFieldFailures`, `heldBack`).

## Shape before (PHP / previous TS)

A field whose resolution THREW (a statement timeout, an unported fn, a broken ddo) was logged as a
batch error and projected as an EMPTY column; the record's row was still written. Against MariaDB
that is `ON DUPLICATE KEY UPDATE <column> = NULL` — the published value was overwritten with
nothing, for every record of the run, while the job finished 'completed'. An rdf property that
failed likewise left a document missing its triple, which replaced the published one.

## Shape after (TS)

The record is HELD BACK — the posture owner C49 set for an external outage
(`ResolvedBatch.skipped`): no row (or rdf document) is written and nothing is removed for it; the
previous publication stays; no dd1758 'published' row is logged for it (`runner.publishedRecordsOf`
excludes held records). Each failure line names the field and ends
`— row SKIPPED (field could not be resolved; previous publication kept; retried by the next run)`;
the skip reason lists the failed columns. A deterministic failure holds the record back on every
run, loudly, until the definition is fixed.

Unchanged: compile-time degradations (`plan.degradations`, a dangling ddo) still publish their
column empty by declaration — they are not resolution failures; an external outage keeps its own
reason; a record whose fields all resolve is byte-identical.

## Reason

An error must never be published as an absence: the public site would lose a value the archive
still holds, silently.

## Gate reconciliation

`test/unit/diffusion_resolver.test.ts` "an UNKNOWN parser fn fails LOUD…" — the pinned contract
moved from "column lands EMPTY, record still publishes" to "no row, record in `skipped`, no
published row" (deliberate contract edit, this entry). Mutant (hold-back disabled) → red.

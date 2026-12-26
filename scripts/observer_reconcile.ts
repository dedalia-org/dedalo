/**
 * ============================================================================
 * OBSERVER MIRROR RECONCILE SWEEP — CLI shell over
 * core/section/record/observer_reconcile.ts (the shared kernel; the v6→v7
 * data-update pipeline runs the same kernel automatically in its success
 * tail — update/engine.ts).
 * ============================================================================
 *
 * Observer mirrors (the hierarchy93 ← rsc387 family: a term record's
 * "who references me" slot, kept SEARCHABLE by persisting it) are maintained
 * by the save-chokepoint observer cascade. Writes that bypass every cascade
 * door leave them stale: v6→v7 migrated/updated data (the reported case —
 * dc1 §2 had 3 rsc387 referencers and a NULL hierarchy93 mirror, zero TM
 * rows) — plus any door that states at its own site that it
 * does not propagate (observers.ts module header).
 *
 * The kernel replays the ONE recompute law (recomputeExternalRelation —
 * row-locked, order-preserved keep, next-id append, TM audit pair) per
 * candidate. Which law runs, and which records are candidates, is the law
 * registry's (core/section/record/external_laws/): law (c) visits referenced
 * targets from matrix_relation_index (trigger truth) ∪ stored-mirror holders ∪
 * (with data_from_field) records linked to an equivalent, at sections from
 * spec ∪ index truth ∪ every section that declares the observer; the copy laws (source_overwrite,
 * set_observed_data) visit records carrying their pointer / ddo ∪ holders, at
 * the declaring sections alone. A section that does not declare
 * the observer (an index face) is never swept — the kernel's host
 * precondition is strict; its stored slots are counted and reported
 * `[not a host]: N stored slot(s) left untouched`.
 *
 * USAGE (dry-run is the default and prints every drifted record):
 *
 *     bun scripts/observer_reconcile.ts
 *     bun scripts/observer_reconcile.ts --observer hierarchy93 --section dc1
 *     bun scripts/observer_reconcile.ts --id 2 --section dc1
 *     bun scripts/observer_reconcile.ts --apply
 *     bun scripts/observer_reconcile.ts --json > census.json
 *     bun scripts/observer_reconcile.ts --budget            # non-zero exit if busted
 *
 * SINCE 2026-08-06 THE SWEEP APPLIES THE FULL LAW, drops included. The
 * grow-only fail-safe (and its `--allow-shrink` opt-in) is GONE: its premise
 * — that the computed set was known too small — expired when the D3 closure
 * landed, and a mirror that can only grow is not a mirror. The one remaining
 * shrink escape is derived by the kernel: a record whose SEED was degraded
 * (missing peer ontology node, malformed peer locator) keeps its drops and
 * says so. Fix the ontology it names, then re-run.
 *
 * THE CENSUS. `--json` emits one line per drifted record
 * {observerTipo, hostSection, sectionId, before, after, dropped, added,
 * seedDefects?, refusal?} so drop volume can be audited BY CAUSE, plus one
 * {observerTipo, hostSection, sectionId, refusal:'recompute_failed'} per
 * record whose recompute THREW (RCZ-085 — named nowhere else there). `--budget`
 * adjudicates the run against engineering/observer_shrink_budget.json and
 * exits non-zero when the corpus wants to delete more than the declared
 * ceiling — a re-runnable pre-deploy check, so a future value-law change that
 * would mass-delete fails here rather than at the next save. With `--apply` the
 * budget is judged on a dry run FIRST, and a busted one writes nothing (RDA-198). That
 * command sweeps twice: with --json every line of both sweeps is JSON, and its `pass`
 * says which one printed it ('census' or 'apply').
 *
 * THE ARGUMENTS ARE A CLOSED LIST (RDA-209): an unknown flag, a repeated one, a
 * scope flag with no value or an --id that is no record id exits 2 before
 * anything is read — a dropped scope would be a sweep of the whole installation.
 *
 * REFUSED LAWS: an observer whose node the classifier refuses (both
 * sub-laws declared, a sub-law next to a top-level data_from_field, a
 * malformed set_observed_data / source_overwrite) is REFUSED wholesale and
 * reported as such — never swept under a fallback law, never reported clean:
 * the run exits 1 (RDA-1656), as it does for a mirror whose host does not
 * resolve and a record whose recompute threw. `--json` gives each one a line
 * {observerTipo, hostSection, reason, refusal:'not_swept'}.
 * Both PHP sub-laws (a: set_observed_data, b: source_overwrite) are ported
 * since 2026-10-30; a well-formed one is swept like law (c).
 */

import { runReconcileCli } from './lib/observer_reconcile_cli.ts';

process.exit(await runReconcileCli(process.argv.slice(2)));

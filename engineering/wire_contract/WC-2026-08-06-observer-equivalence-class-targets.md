# WC-2026-08-06-observer-equivalence-class-targets — a class edge recomputes the whole class, not its endpoints

- **Date:** 2026-08-06.
- **Decision:** — (write-cascade target rule; DEC-12 gate:
  `test/unit/observer_equivalence_native.test.ts`).

### Shape before (PHP)

PHP propagates to the locators in the saved component's value (plus the saved
record itself when `use_self_section` is set). For an ordinary relation that
is complete. For a **`data_from_field` peer** it is not.

`set_dato_external` reads `properties.source.data_from_field` to widen its
SEED: the mirror lists records referencing this record *or any of its
equivalents*, where "equivalents" is the dd621 transitive closure (v6
`class.component_relation_common.php:1996-2022`). So when the observed
component IS that peer, a save on it does not change one link — it
**re-partitions an equivalence class**. PHP still propagates only to the
direct endpoints, which means PHP's own mirrors are wrong for any class with
three or more members: in `A—B—C`, changing the `B—C` edge also changes A's
class, and A is never visited.

### Shape before (TS, until 2026-08-06)

Same as PHP, inherited.

### Shape after (TS)

In the `set_dato_external` branch, when the observed tipo appears in the
observer's own `properties.source.data_from_field`, the target set is expanded
to the equivalence-class closure:

```
targets = closure(savedRecord) ∪ ⋃ closure(r) for r ∈ removedLocators
```

This one formula is complete in both directions, with no add/remove branching:

- **Removal (split).** Any node `n` whose mirror must change is either still
  connected to the saved record — so `n ∈ closure(saved)`, computed *after*
  the write — or every pre-removal path from `n` to the saved record crossed a
  removed edge; the prefix up to the FIRST such edge `saved—rᵢ` avoids all
  removed edges, so `n ∈ closure(rᵢ)`.
- **Addition (merge).** `closure(saved)` is already the merged class and
  contains every `closure(r)`. Redundant, deduped, free.

The walk uses **`getStoredWithReferences`** — the same primitive
`collectExternalSeed` uses — so the TARGET law and the VALUE law cannot drift
apart. Each root gets its own memo: `getReferencesRecursive`'s `expanded`
cache is per-call by contract, and sharing it across roots would suppress
re-expansion and truncate later roots.

Two things guard the cost and the concurrency:

- The expansion is gated on the CHEAPEST test first — `data_from_field`
  membership — then on the same dispatch `getStoredWithReferences` itself
  uses (`component_relation_related` AND dd467/dd621). An edge with no
  `data_from_field` (the live `hierarchy93 ← rsc387` family) short-circuits
  before any node resolution and pays nothing; a dd620 or non-related peer
  skips the walk rather than computing an empty one.
- The final target set is **sorted by `(section_tipo, section_id)`** before
  the recompute loop. Each recompute takes the target row's `FOR UPDATE` lock
  and `withTransaction` JOINS an ambient transaction (`import_csv` wraps whole
  rows), so with class expansion one save can lock every member and the locks
  accumulate to the outer COMMIT. Unordered acquisition across two concurrent
  imports touching one class would deadlock.

A class wider than 50 targets is logged and counted
(`observers_equivalence_class_wide`) but **never refused** — refusing would
re-create exactly the staleness the expansion exists to remove. The counter is
the signal that a class has degenerated and the ontology needs a look.

### Reason

TS is deliberately MORE correct than the oracle here. The live chain is
`numisdata161 → numisdata36 → numisdata77`: coin types linked as equivalents
share their coins in the public portal. With the endpoint-only target set, a
three-type equivalence group showed the wrong coin list on whichever member
the save did not mention — silently, and in the direction users actually see.

Measured cost: the closure walk is ~2 queries per node with the memo, classes
on this install are ≤10 members, roots are `1 + |bag| + |removed|` — single-
digit milliseconds, an order of magnitude below the recomputes themselves
(p50 1.3 ms each, worst real case 22 ms). The real cost driver is that the
NUMBER of recomputes rises from ~2 to the class size, which is the point.

### Gate reconciliation

No fixture re-harvest — no wire shape changes, only which records recompute.
The gate builds a deliberately ASYMMETRIC three-member chain (X stores Y, Y
stores Z, so X reaches Z only transitively) and asserts that changing the
`Y—Z` edge recomputes X, in both the split and merge directions. Verified
load-bearing: disabling the expansion turns both directions RED.

### Addendum 2026-12-16 — one walk per class (RC deep audit RCZ-012 / RCY-026)

No wire change. The cost note above held for one root; it did not hold for a
save naming N members of one class: the expansion walked the whole class once
PER ROOT, and every recomputed member re-walked it for its seed — ~4·N²
statements inside the saving request. Now one memo per dispatch edge
(`relations/related.ts` `equivalenceClassOf`, the RCY-031 symmetric-class
rule): the expansion walks each class once, and every target's law-(c) seed
takes that class as its closure half (`{target} ∪ stored ∪ references` is the
class itself). A remembered class is as old as its walk, so the edge's loop
ends with ONE re-walk per class; a moved class (`observers_equivalence_class_moved`)
redoes the edge's targets on fresh per-target walks — the pre-memo convergence.
A non-symmetric class is still walked per root. Gate:
`test/unit/observer_equivalence_query_budget_native.test.ts` (statements at N and
4N members must grow linearly; the per-root mutant measured 271 → 2755, ×10).

### Addendum 2026-12-17 — bound + defer (RCZ-012, owner ruling 2026-12-17)

The linear walk above still left the NUMBER of targets one save recomputes unbounded inside
the saving request (a term used by thousands of records, a large class). New operator key
`OBSERVER_INLINE_TARGETS_MAX` (catalog `src/config/catalog/db.ts`; min 1; default 200, owner
ruling 2026-12-17 — the measurements and derivation are in the catalog doc): the mirror
recomputes ONE save's propagation runs inline, counted over every edge and its cascade
(`CascadeDeferral.inline`, `cascade_deferral.ts` `admitInline`). An edge that would pass it is deferred WHOLE (its class memo
and convergence re-walk stay whole on the inline side): each target becomes a dd1604
`observer_obligation` row — a `recompute` of that one covered slot — written in ONE
transaction, ONE multi-row INSERT per 200 targets (`pending_task_store.ts insertPendingTasks`
→ `matrix_write.ts insertMatrixRowsSequenceId`), before the propagation returns
(`obligation_ledger.ts` `deferObserverRecomputes`), then drained by a maintenance-lane background job
(`observer_deferred_recompute`) with the spilled-group drain
(WC-2026-12-13-obligation-ledger-spill): each row settled or kept with its error; a process
that dies first leaves the group to the next boot's replay; a refused submit drains it in the
request (`observers_recompute_deferred_inline`). Counter `observers_recompute_deferred`
(targets). Wire: the save's answer no longer waits for deferred mirrors — their records show
the value from before the save until the job reaches them; `observers_data` of the save
response carries only the inline ones. LIMITS, stated: (a) the deferral itself stays in the
request — one statement per 200-target page, the Time Machine high water read once per group
(measured on the suite DB: 13 ms for 200 targets, 71 ms for 2000; per-row INSERTs had cost
~0.5 ms per target); the rest of a large save's time is writing its own N locators, deferral
or not. (b) a deferred target recomputes on its own walk (no class memo), and its
covered-slot recompute always hops (as every `recompute` row does): the background drain costs
what the request used to (2000 targets: job done 3.1–3.4 s after the save vs 2.9 s inline). Gate: `test/unit/observer_inline_bound_native.test.ts` (B1 within the bound inline; B2
past it deferred to one job that converges and settles; B3 a death before the job, replayed;
B4 a refused submit drained in the request). Mutant (never defer) → B2–B4 red.

### Addendum 2026-12-23 — one bound for the whole operation (RDA-129/130/165/184/207/208), and the reconcile reaches equivalents (RDA-176)

The bound above counted per propagation and mirror recomputes only. Now (`cascade_deferral.ts`):

- one counter per operation, shared by every hop of its cascade, over all four step kinds (mirror, info,
  relay, `refresh_data`); a target already run or already deferred by the operation is not counted again,
  and an operation leaves ONE group and ONE job, not one per edge;
- a deferred step keeps its depth and chain, so the cycle and depth refusals hold in the background;
- LIMIT (b) no longer holds for a deferred step: its drain hops only when the recompute wrote;
- a group whose owning process is gone (the stdio MCP server has no drain of its own) is adopted by a
  running web server's sweep, every 60 s, not only by the next boot.

`observer_reconcile` selected candidates from the direct references and the stored mirrors, so a mirror
whose value comes only through an equivalent (`data_from_field`, dd621/dd467) and is missing was reported
clean. The candidate set now includes the equivalents (`external_laws/inverse_search.ts`
`equivalentHolderIds`). Gates: `observer_inline_bound_native`, `durable_observer_obligation_native`,
`observer_equivalence_native`, `observer_reconcile_discovery_native`.

# WC-2026-12-20-rag-reconcile-store-unavailable — the RAG presence reconcile fails as `rag.store_unavailable`, and counts only confirmed markers

- **Date:** 2026-12-20 (code-quality program, audit P2-9).
- Code: `src/ai/rag/indexer.ts` (`readVectorSectionIds`, `RagIndexer.reconcileSection`), `src/ai/rag/reconcile.ts` (`RAG_INDEX_RECONCILE` → `reconcileRagSections`), `src/ai/rag/queue.ts` (`enqueueOrThrow`), `src/ai/rag/cli/rag_drain.ts` (`reconcileSectionMarkers`); registry code `rag.store_unavailable` (`src/core/errors/registry.ts`, label `error_rag_store_unavailable`).

## Shape before → after

| `rag_index` reconcile (maintenance `reconcile_status` / `run_reconcile`, the scheduler gauge) | Before | After |
|---|---|---|
| the vector database cannot be read for ANY swept section | the run SUCCEEDED: every matrix record counted `missing`, `drift` = the section's record count, an apply enqueued them all | the run FAILS: the gauge's `error` is `rag.store_unavailable` (503 / `unavailable`, retryable), nothing is enqueued |
| it cannot be read for SOME sections (a store dropped mid-sweep) | as above, per section | those sections are `detail.sections[<tipo>].skipped = 'rag.store_unavailable'` and listed in `detail.unreadable` (new key), nothing enqueued for them; the other sections' confirmed markers stay counted in `applied`; the report is `deferred: {reason: 'rag.store_unavailable'}` (the drift is owed) |
| a marker write the queue refused | counted in `applied` / `detail.enqueued` (the save-path `enqueue` swallows) | not counted; `detail.failed` carries the count (new key); the drift stays owed |
| a correction for an id < 1 (nothing written) | counted | not counted |
| `detail.sections[<tipo>]` | `{missing, orphan}` (`skipped: 'no matrix table'`) | unchanged keys; `skipped` may also be `'rag.store_unavailable'` |

`rag_drain --reconcile <section>` prints `queued X of Y` (was: the correction counts as if queued), exits 1 when a marker was not written, and fails on an unreadable store.

## Gates

`test/unit/rag_reconcile_store_fault_native.test.ts` — fault injection on the store's own `listSectionIds`: the reader answers `unavailable` (registered in `engineering/authoritative_readers.json`), `reconcileSection` throws `rag.store_unavailable` with NOTHING enqueued, confirmed/failed counting; the maintenance door `reconcileRagSections` (`applied` = confirmed, `detail.failed`, dry run, one unreadable section → skipped + deferred with the others counted, none readable → fails `rag.store_unavailable`, any other failure not absorbed); the CLI door and its exit code. Red on the pre-fix code (the `.catch(() => [])` enqueued every matrix id).

**Fixture interaction (DEC-14b):** no frozen ORACLE fixture records a reconcile run; no re-harvest.

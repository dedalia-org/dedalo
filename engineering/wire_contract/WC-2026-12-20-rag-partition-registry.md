# WC-2026-12-20-rag-partition-registry — a model's vector partition is named by a registry, its dimension verified (`rag.dimension_mismatch`), and the vector schema upgrades itself

- **Date:** 2026-12-20 (code-quality program, audit P3-22).
- Code: `install/db/rag_embeddings.sql` (`rag_model_partition`, `rag_legacy_partition_dimension`, `rag_partition_of`, the eager-adoption block, `rag_create_model_partition`, `rag_drop_model_partition`, `rag_schema_meta`); `src/ai/rag/vector_store.ts` (`ensureRagSchema`, `RAG_SCHEMA_SHA256`, the write doors `ensureModelPartitionTyped` / `upsertEmbeddingRows`, `runDense`); `src/ai/rag/indexer.ts` + `src/ai/rag/queue.ts` (a non-retryable store refusal reaches the drain); registry code `rag.dimension_mismatch` (`src/core/errors/registry.ts`, label `error_rag_dimension_mismatch`).

## Shape before → after

| Vector store (`dedalo7_rag`) | Before | After |
|---|---|---|
| a model's partition name | `rag_embeddings_<slug of the model id>` — two ids that slug alike (`A.b` / `a_b`) shared one name; the second model never got a partition and every insert for it failed | `rag_embeddings_p<n>` from the registry `rag_model_partition` (injective); a pre-registry partition bound to exactly that model is ADOPTED under its old name — eagerly whenever the schema file is applied (dimension from its index, else a stored row), else at its first write |
| the provider answers vectors of another size than the model's index — on WRITE | every insert failed on the index cast (`::vector(D)`), untyped; the indexer counted it a transient failure and re-embedded the record on every drain | refused before any write: `rag.dimension_mismatch` (409 / `conflict`, operator, not retryable; SQLSTATE `DRD01` from the provisioner). The drain PARKS the marker at once: `rag_index_queue.last_error` = `rag.dimension_mismatch (op=…)`, one log line with the message; kept for the re-index |
| … on a dense QUERY (semantic search, ask, identify) | `internal.unexpected` (the pgvector cast error) | `rag.dimension_mismatch` through the request's failure envelope (409) |
| the operator's rebuild | — | `SELECT rag_drop_model_partition('<model>')` (finds a registered partition or an unadopted pre-registry one) + re-index |
| an existing install after a schema change | re-apply `rag_embeddings.sql` by hand | the store re-applies it (advisory-locked, one transaction) on the first write when `rag_schema_meta.sha256` is not `RAG_SCHEMA_SHA256` — the file's own sha256, so no version number exists to forget — and stamps it; a database without the table, or applied by hand, has no stamp |
| `ensureModelPartition` / `replaceRecordChunks` (slug-named DDL, no production caller) | exported | deleted |

No envelope changes shape; the new code reaches a client on a dense query's failure envelope, and the operator through the queue's `last_error` and the drain's log on the write path.

## Gates

`test/unit/rag_partition_registry_native.test.ts` (DB tier, suite vector database): colliding-slug models get distinct partitions and both write; racing first writes register once; a changed dimension refused typed on write (nothing written) and on a dense query through both builders (`denseSearch`, `queryDense`), the drop door rebuilds; eager adoption (index dimension, row dimension), first-write adoption of an empty child, a refusal never orphans a child (the drop door finds it); a REAL pre-registry database (old provisioner, no registry, no stamp table) brought up by one write; concurrent upgraders land on one stamp; `RAG_SCHEMA_SHA256` equals the file's sha256; hermetic: the indexer throws a non-retryable refusal to the drain from the text and the image half, and a refused half never stops the other; no test names a slug partition. `test/unit/rag_queue.test.ts`: the drain parks a non-retryable refusal at once under its code; a retryable one backs off. Teardown of every RAG gate's scratch model goes through `test/helpers/rag_scratch_partition.ts`. `test/unit/rag_hnsw_index_use_native.test.ts` reads each partition's name from the registry and asserts the `rag_embeddings_p<n>` form.

**Fixture interaction (DEC-14b):** no frozen ORACLE fixture records the vector store's DDL or partition names; no re-harvest.

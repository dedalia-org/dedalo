---
title: Semantic search keeps one index per embedding model even when two model names look alike, refuses vectors of the wrong size with a clear error, and upgrades its database by itself.
type: fixed
audience: admin
date: 2026-12-20
wc: WC-2026-12-20-rag-partition-registry
---
Before, the vector database named each embedding model's storage after a simplified form of the model name. Two models whose names differed only in punctuation or case (for example `A.b` and `a_b`) collided: the second could never store vectors. If an embedding service started answering vectors of a different size for the same model, every write and search for it failed with a database error, and the index queue retried the same records forever.

Now each model gets its own storage, named from a registry that also records the vector size its index was built for. A model whose vectors change size is refused with `rag.dimension_mismatch` ("The embedding model's vectors do not match the size its index was built for"), both when indexing and when searching. The queue keeps the affected records parked with that code instead of retrying them. To rebuild it, run `SELECT rag_drop_model_partition('<model>')` on the vector database, then re-index. Existing storage is kept under its old name. The vector database also upgrades itself: after an update that changes its schema, the first index write applies it, with no manual step. See [semantic search](./administration/ai/rag_cookbook.md).

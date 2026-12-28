---
title: The semantic-index presence check no longer queues a full re-index when the vector database cannot be read, and reports only the corrections it really queued.
type: fixed
wc: WC-2026-12-20-rag-reconcile-store-unavailable
audience: admin
date: 2026-12-20
---
Before, when the vector database was down, the presence check (`rag_drain --reconcile <section>` and the `rag_index` reconcile in Maintenance) read it as empty: every record of the section looked unindexed, and an apply queued a re-embedding of all of them. It also reported every correction it asked for as queued, even when the queue refused the write.

Now an unreadable vector database stops the check with `rag.store_unavailable` ("The vector database could not be read") and queues nothing; run it again once the database answers. If only some sections could be read, the Maintenance check reports the others, marks the unreadable ones as skipped, and shows the run as deferred. The report counts only markers that were really written, and lists the ones that failed as `failed`. `rag_drain --reconcile` exits with status 1 when a marker could not be written, as `--reindex` already did. See [semantic search](./administration/ai/rag_cookbook.md).

---
title: The semantic index follows linked records, failed reads and empty records. Re-index once.
type: fixed
audience: admin
date: 2026-12-23
breaking: true
---
Renaming a linked record (a mint, a person) now refreshes the records that quote it. A failed read
during indexing is retried instead of emptying the record's index, and reconcile no longer queues records
with nothing to index on every run, nor misses those indexed only under a previous model. **Action:** run
`bun run src/ai/rag/cli/rag_drain.ts --reindex <section_tipo>` for each section you search by meaning.
Existing entries stay searchable, but until they are indexed again they do not follow their linked records
or give page and time positions. See [RAG operations](./administration/ai/rag.md#operations).

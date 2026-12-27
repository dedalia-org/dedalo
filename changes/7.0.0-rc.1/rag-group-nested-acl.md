---
title: Semantic search no longer shows text from a linked record that the user may not read; existing search groups must be re-indexed.
type: security
audience: admin
date: 2026-12-11
breaking: true
wc: WC-2026-12-11-rag-group-nested-acl
---
A search group can include text from linked records (for example, the name of a linked person). Semantic search checked the user's access to the record's own fields only, so a user who may not read that linked field still found the record by its text and read it in the result snippet. Every field a group includes is now checked at the section it comes from, in semantic search, retrieval, grounded answers and the AI assistant's search tools. **Action needed:** text indexed before this update does not record which fields it includes, so it is withheld from everyone until it is indexed again. On an installation with semantic search enabled, run `bun run src/ai/rag/cli/rag_drain.ts --reindex <section_tipo>` for each section that has search groups; the regular drain then re-indexes them. See [the RAG guide](./administration/ai/rag.md).

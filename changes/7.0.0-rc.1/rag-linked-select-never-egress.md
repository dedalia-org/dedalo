---
title: The terms of a section that must stay inside no longer reach an external AI provider through a linked record; sections with search groups must be indexed again.
type: security
audience: admin
date: 2026-12-23
breaking: true
wc: WC-2026-12-11-rag-group-nested-acl
---
A section can be listed as one whose text is never sent to an external AI provider. The check missed one case: the
term of a select, radio button or check box field that belongs to a linked record, included in a search group. That
term could be part of the text sent for a grounded answer. It now restricts the text like any other.

**Action needed:** text indexed before this update keeps the incomplete list. On an installation with semantic search
enabled, run `bun run src/ai/rag/cli/rag_drain.ts --reindex <section_tipo>` for each section that has search groups.
See [the RAG guide](./administration/ai/rag.md).

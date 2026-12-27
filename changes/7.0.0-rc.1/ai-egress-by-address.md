---
title: Semantic search and the AI tools now decide whether a model is local from its address, and record text no longer reaches an outside embedding service unless you allow it.
type: security
audience: admin
date: 2026-12-20
breaking: true
wc: WC-2026-12-20-ai-egress-by-address
---
Before, the indexer sent the text of every record to whatever embedding service `DEDALO_RAG_EMBEDDING_ENDPOINT` named, even when a section was on the never-egress list (`DEDALO_RAG_EXTERNAL_PROVIDER_FORBIDDEN_SECTIONS`). And "local" was a label: a question answered by a model on `127.0.0.1` was treated as external and refused, while an image service named only by a vendor URL was treated as local, so identification by photograph skipped its tool permission and its daily limit.

Now one rule decides, from the endpoint **address**: this machine (`127.0.0.1`, `localhost`, `[::1]`) or a private-network address literal (`10.x`, `172.16–31.x`, `192.168.x`, `fc00::/7`) is local; a public address, a shared carrier address and any DNS name are not. A local model receives everything. An outside one receives record text and photographs only when you opt in, and never those of a section on the never-egress list. The text indexer withholds a document before the call (counted as `rag_index_egress_withheld`, and stated once in the log when every document is withheld), including text resolved into a record from a forbidden section; when a withheld record has CHANGED, its old index entries are removed rather than kept. A local endpoint that forwards to a vendor (a gateway) is declared with `DEDALO_RAG_LLM_EGRESS=external` / `DEDALO_RAG_EMBEDDING_EGRESS=external`, and a redirect from any AI service is a failed call, never followed.

**Action needed** if your embedding service runs outside your premises, or is named by a DNS name: with the default `DEDALO_RAG_ALLOW_EXTERNAL_PROVIDER_DEFAULT=false`, no record text is indexed through it. Name a model on your own network by its IP address, or set the key to `true` if your institution allows record text to leave, then re-index, once for each section that declares embed groups: `bun run src/ai/rag/cli/rag_drain.ts --reindex <section_tipo>`. An assistant model declared `"egress": "local"` whose address is not local is now treated as external. See [the configuration reference](./administration/configuration/config.md) and [semantic search](./administration/ai/rag_cookbook.md).

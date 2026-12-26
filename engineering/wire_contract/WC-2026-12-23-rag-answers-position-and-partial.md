# WC-2026-12-23-rag-answers-position-and-partial — a passage says where it is, and a cut answer says so (RDA-547/500/562)

**Adopted:** 2026-12-23 · **Area:** `dd_rag_api` and the assistant's RAG tools

## Shape before (TS)

A passage carried `chunk_index` only. A reader with few grants got the readable part of ONE candidate
window, sometimes nothing, with no sign that more existed.

## Shape after (TS)

- `retrieve` / `get_agent_context` hits and `ask` provenance add `tc_in`, `tc_out` (timecodes) for a timed
  transcription and `page` for a paged document. A key is absent when the chunk has no such place.
- The candidate window grows (×4 per step, inside the existing 1000-row ceiling) until enough readable
  candidates are found. When the ceiling cuts the search the envelope adds the extension key
  `partial: true`; it is absent otherwise. Actions: `semantic_search`, `retrieve`, `get_agent_context`,
  `similar_to`, `similar_objects`, `search_by_text_image`.
- The agent's `dedalo_semantic_search` / `dedalo_retrieve_passages` payload becomes
  `{hits|passages: […], partial: true}` when cut; unchanged otherwise. Passages of two embed groups of
  one record are two passages (they were deduplicated by chunk number alone, RDA-521).

`partial` states a fact of the caller's own search (the ceiling was reached), never how many records the
ACL withheld.

## Gates

`rag_group_nested_acl_native`, `rag_api`, `rag_chunker`, `agent_loop` (RDA-521).

**Fixture interaction (DEC-14b):** none.

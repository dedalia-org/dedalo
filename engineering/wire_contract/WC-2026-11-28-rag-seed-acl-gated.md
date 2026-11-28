# WC-2026-11-28-rag-seed-acl-gated — similarity seeds pass the RAG ACL gate

- **Date:** 2026-11-28 (RC delta audit RCD-07, S2).
- **Decision:** DEC-12 (native gate in the same commit). No owner decision needed: a read the
  human API refuses must not be answerable through the AI layer ("AI tools denied exactly where
  humans are denied", RAG DoD).

## Shape before

`dd_rag_api` `similar_to`, `similar_objects`, `characterize_object` (and every in-process caller
of `similarTo` / `ObjectRetrieval.findSimilarObjects`: identify propose / cluster image
neighbours) read the caller-named seed's STORED vectors with no authorization; only the
neighbours passed `aclGate`. A seed outside the caller's project scope, or whose chunk was built
from a component the caller holds level 0 on, returned its neighbours (+ per-hit similarity);
hybrid image mode used the hidden seed's `source_text` as the lexical query; characterize
returned proposals for it.

## Shape after

The seed's stored chunks pass the SAME gate as a hit before use (`retrieval.ts`
`gateSeedVectors` → `aclGate`): section read grant, the chunk's own component (group chunk:
every contributing component, fail-closed on none), per-record projects ACL. Unreadable chunks
are dropped; none left ⇒ the existing "no vectors" answer: `similar_to` / `similar_objects`
`data: []`, `characterize_object` `{proposals: {}, neighboursConsidered: 0}` — byte-identical to
an unindexed record, so the seed is never an existence oracle. Readable seeds: unchanged.
`StoredRecordVector` (internal, `vector_store.ts getRecordVectors`) gains `componentTipo` +
`chunkMeta`.

## Gate

`test/unit/rag_seed_visibility_native.test.ts` — suite DB, test2 scratch records 946711-946715,
read-door fixture CONTROL persona; rows written to the suite RAG store under a private facet
`rag:zzseedvis` + private image model partition (dropped after). Pairs: in-scope seed → NEAR,
out-of-scope seed → [], seed chunk from a 0-grant component (test91 / test100) → []; visual +
hybrid; characterizer; `similar_to` door hidden ≡ unindexed (byte-compare). Superuser leg proves
the hidden seed is indexed with neighbours.

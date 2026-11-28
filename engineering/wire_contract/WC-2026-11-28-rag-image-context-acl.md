# WC-2026-11-28-rag-image-context-acl — an image vector's context is gated per role component

- **Date:** 2026-11-28 (RC delta audit RCD-08, S2).
- **Decision:** DEC-12 (native gate in the same commit). No owner decision needed: the RAG DoD
  ("AI tools denied exactly where humans are denied") and the group-chunk law (RAG-01) already
  settle it — a text composed under the system principal is gated on every component that wrote it.

## Shape before

An image row's `source_text` is the context summary (`typology: X · period: Y`) built by
`image_source.ts buildImageContextSummary` under `RAG_SYSTEM_PRINCIPAL` from the section's
`rag.context.metadata` role components. The row recorded no contributors and `aclGate`
authorized it on `[section, media component]` only. A role granted the section and the image but
level 0 on a role component received that component's value in clear: `context` of
`similar_objects` / `search_by_text_image` / `identify_by_image`, `snippet` of `search` /
`retrieve` whose lexical leg matched the row (the text lexical leg has no modality filter), and
could probe it through the hybrid lexical legs.

## Shape after

- **Index:** `buildImageContextSummary` returns `{ text, contributors }` — the role component
  tipos whose non-empty value entered the text, role order. The image row stores
  `chunk_meta.contributors = [{ componentTipo, sectionTipos: [<host section>] }]` (the group-chunk
  shape; a role reads the host record only, no deep resolution). Contributors join the image
  staleness key; `IMAGE_HASH_VERSION` `img_v2` → `img_v3`, so the next index pass rewrites every
  image row.
- **Gate:** `retrieval.ts chunkGateTipos` — a non-group chunk is authorized on its component AND
  every recorded contributor (≥1 each, beside the section grant and the per-record projects
  ACL). All or nothing: a row whose context the caller cannot read in full is not returned (no
  per-role redaction — the lexical legs rank on the whole text, so a redacted row would still be
  an oracle). Covers every image door through the one chokepoint (`aclFilterCandidates`,
  `gateSeedVectors`, `semanticSearch` / `retrievePassages`).
- **Pre-law rows:** an image row (`chunk_meta.media_tipo`) with context text and NO
  `contributors` key cannot say what wrote its text → withheld from EVERY caller (global admin
  included) until re-indexed. Operators: after upgrading, re-index every record with images
  through `RagIndexer.indexRecord(locator)` (text AND images), or `RagQueue.enqueue()` + drain
  (`src/ai/rag/cli/rag_drain.ts`, whose dispatch is `indexRecord`). NOT `indexRecordText`: it
  re-embeds text only and leaves every pre-law image row withheld. Image rows with an empty
  context are unaffected.
- Consumer-visible: fewer hits for roles lacking a role component; the hit / object shape is
  unchanged.

## Gate

`test/unit/rag_image_context_acl_native.test.ts` — suite DB, test2 scratch 946731-946734, CONTROL
persona (test2, test99, test52 = 1; test162 = 0), rows written by the REAL indexer + context
builder (stand-in extractor, offline multimodal provider, private partition `zzctxacl-mm`
dropped after). Stored contributors (empty role excluded); superuser premise; chokepoint;
`findSimilarObjects` visual + hybrid; a 0-grant-context seed; `searchByTextImage`; text
`semanticSearch` lexical probe; pre-law row withheld (hit and seed) then served after re-index.

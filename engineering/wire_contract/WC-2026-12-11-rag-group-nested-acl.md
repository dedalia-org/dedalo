# WC-2026-12-11-rag-group-nested-acl — RAG group chunks: declared nested ddos gated at their own section

- **Date:** 2026-12-11 (RC delta re-audit `audits/2026-11-29_rc_deep/delta_reaudit/` RCY-087, S2).
- **Decision:** delta REMEDIATION C9. DEC-12 gates: `test/unit/rag_group_nested_acl_native.test.ts`
  (real store + `semanticSearch`, read-door CONTROL persona: denied nested pair → no hit; pre-law
  row → withheld from everyone), `test/unit/rag_resolution.test.ts` (*declaredNestedPairs*, the
  recorded `gated` pairs), `test/unit/rag_indexer.test.ts` (the group staleness key covers the
  contributors).
- **Shape before (TS):** `chunk_meta.contributors` = `[{componentTipo, sectionTipos}]` (top-level
  entries only). `aclGate` checked the host section + those host components; a declared nested
  entry (`{tipo:'dd812', section_tipo:'dd810', parent:'rsc138'}`) embedded target-section text
  that a role denied `dd812@dd810` still matched (lexical leg) and read as the `snippet`
  (`semantic_search`, `retrieve`, `get_agent_context`, `ask`, the agent RAG tools).
- **Shape after (TS):** each contributor also carries `gated: [{sectionTipo, componentTipo}]` —
  every declared descendant of the top-level entry at every plain section it declares (a nested
  entry with no plain section is the relation's own-config child, raised to read by the human
  read — decision (d) — and not recorded). `aclGate` requires `ddoIsAuthorized` on every pair
  (all or nothing). A group row whose contributors lack `gated` fails closed. The stored
  `source_hash` of a group chunk is now `groupChunkHash(text hash, contributors)`
  (`GROUP_META_VERSION gmeta_v1`), so the next index pass of each record re-embeds its group
  chunks; until then they are withheld.
- **Reason:** parity with the human read's per-ddo gate (read.ts unscopedColumnReadable →
  ddoIsAuthorized at the declared section); a chunk is one text — a caller who may not read
  every part of it does not get it.
- **Amended 2026-12-23 (RDA-612):** a contributor's `resolvedFrom` (the sections whose terms a select printed as
  text, read by the never-egress check) was filled only for a select of the host record. It is now filled for one at
  any depth (`labelSourcesOf`, select_family.ts), so the term of a never-egress section reached through a portal
  restricts the chunk. It is part of `groupChunkHash`: a stored row gains it at the next index pass of its record,
  and until then keeps the old, shorter list. Gate: `rag_role_reader`.
- **Gate reconciliation:** no parity gate covers RAG (TS-only surface).
- **Fixture interaction (DEC-14b):** none — no re-harvest.

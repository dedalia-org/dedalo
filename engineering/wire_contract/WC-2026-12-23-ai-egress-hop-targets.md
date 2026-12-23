# WC-2026-12-23-ai-egress-hop-targets — the egress gate classifies every section a search path reaches (RDA-104)

**Adopted:** 2026-12-23 · **Area:** the assistant's record-content tools on an external model

## Shape before (TS)

The gate classified the sections a call NAMED. The engine joins a path step to every configured target of
its link field, so a path naming the public target of a two-target portal tested values inside the
restricted one, and the matching public records went to the external model.

## Shape after (TS)

`src/ai/agent/egress.ts` adds the sections each hop reaches, from the join's own function
(`hop_scope.ts` hopCandidateSections), hop by hop, in the typed filter, `raw_sqo` filters, sort paths and
`referenced_by` sources (a list of source sections is read too). One restricted section refuses the call
(`mcp.egress_restricted`, unchanged). A path that cannot be classified refuses it too. A call that reaches
only public sections is unchanged.

## Gates

`agent_egress_gate` RDA-104 (six call shapes and a two-hop chain: refused for the unnamed restricted
sibling, admitted when all are public, not refused for a section the path does not reach).

**Fixture interaction (DEC-14b):** none.

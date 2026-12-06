# WC-2026-12-06-caller-chain-ontology-only — a caller chain verifies against the section's ONTOLOGY map, never a dd1244 preset

- **Date:** 2026-12-06 (RC deep audit — RCX-272; lane W1).
- Code: `src/core/relations/caller_chain.ts` `sectionMapNode` →
  `src/core/section/read.ts` `deriveSectionDdoMap(…, ontologyOnly)` →
  `src/core/relations/request_config/build.ts` `withSectionPreset` (`RequestConfigContext.withoutPreset`).
- Related: WC-2026-11-04-rqo-source-callers (whose "ontology map only / fail-closed" wording
  this makes TRUE).

## Shape before

The chain verifier's section map was built with the STAGE-2 preset: the ambient
principal's active dd1244 preset (own, else public). A preset's nested line under a portal
made a chain VERIFY; its child was inherited (served raised to read), and it widened the
chained read floor and host-component admission. The preset was chosen from the ALS
principal, not the chain's `input.principal`.

## Shape after

The verifier derives the section's ONTOLOGY map only (`withoutPreset`). A list whose columns
came from a preset (or a client show) is not reproduced: a chain naming such a line is
refused and the read falls back to the target's own config — fail-closed, never more than no
chain. No preset is chosen at all, so no identity mismatch remains. Page-1 reads still apply
presets exactly as before.

## Keys a client can no longer send (effectively)

`source.callers` chains through a preset-only nested line (they verify no more).

## Gates

`test/unit/caller_chain_ontology_only_native.test.ts` (zzccp situation; preset planted by a
spy on `resolvePresetRequestConfig`): control — the ordinary section map takes the preset's
nested M; an ontology line verifies; the preset-only line M does not. Mutant (flag dropped in
sectionMapNode) → the M leg red.

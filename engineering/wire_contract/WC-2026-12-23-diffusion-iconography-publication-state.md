# WC-2026-12-23-diffusion-iconography-publication-state — an iconography field publishes no unpublished record, and never an empty value it could not read

- **Date:** 2026-12-23 (RC deep audit, Phase C2: RDA-117, RDA-118).
- Code: `src/diffusion/resolve/resolver.ts` (`hopTargetPublishable`, `iconographyAtoms`,
  `iconographyTermsOf`), `src/diffusion/resolve/ddo_fns.ts` (`iconographyOptionsOf`).

## Shape before (previous TS)

1. `get_diffusion_iconography` replaced its hop before the publication check ran: the terms of a
   scene record flagged not public were joined into the owner's public column, for every principal,
   although the field declares `filter_unpublishable: true`.
2. A ddo without `inner_relation` read one installation's component by default. Where the linked
   section does not own that component the field resolved to nothing, and NULL was upserted over the
   previous public value in a run that reported success.

## Shape after (TS)

1. A scene and a term are judged like any hop target: the table node's `is_publishable` override,
   else the record's own flag. One that is not published contributes nothing. The field-level
   `is_publishable` override still skips the check.
2. When the scene holds nothing under the inner component AND that component is not one of the scene's
   section, the field FAILS (`diffusion.plan_compile_failed`, public message naming the hop, the
   component, the linked section and the remedy) — on every run, and the run is reported as partial.
   The record is NOT held back (coordinator correction, same day): the field never held a value, and
   one wrong ddo must not withhold the rest of the record. It publishes with that field empty, as it
   did, and the failure line says so (`MisconfiguredFieldError`, `src/diffusion/resolve/misconfigured_field.ts`).
   An RDF property in that state is left out of its document, reported the same way. A right component that is merely empty still publishes an honest empty value.

## Reason

The public tier must carry only what a curator published, and an empty column must never be the
SILENT outcome of a definition that cannot work.

## Gate reconciliation

`test/unit/diffusion_frontier_scope_native.test.ts` LAW 5 legs (e) and (f): scene flag off, term flag
off, missing and foreign `inner_relation`. Each guard removed → red. The producer census
(`diffusion_reached_target_frontier`) now carries a `publication` axis with its own pin.

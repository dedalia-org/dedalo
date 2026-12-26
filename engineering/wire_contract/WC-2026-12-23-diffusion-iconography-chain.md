# WC-2026-12-23-diffusion-iconography-chain — an iconography field reads its terms from the step below the portal

- **Date:** 2026-12-23 (owner decision).
- Code: `src/diffusion/resolve/ddo_fns.ts` (`iconographyOptionsOf`), `src/diffusion/resolve/resolver.ts`
  (`iconographyTermsOf`, `prepareFields`).
- Changes the ontology contract of WC-2026-12-23-diffusion-iconography-publication-state (point 2), same release.

## Shape before (PHP and previous TS)

The portal ddo carried `fn: get_diffusion_iconography` and, as an option of the function, `inner_relation`:
the component of the linked section that holds the terms. No shipped node declared it. Other ddos of the
`ddo_map` were not read, and with one below the portal the column published nothing.

## Shape after (TS)

```json
"ddo_map": [
  { "tipo": "<portal>", "section_tipo": "self", "fn": "get_diffusion_iconography", "fn_terminal": true },
  { "tipo": "<component that holds the terms>", "parent": "<portal>" }
]
```

- Exactly one ddo below the portal. More than one, a second level, or one whose `parent` is not the portal:
  the field fails (`diffusion.plan_compile_failed`) and the record is published with that field empty.
- `inner_relation` is not read.
- No ddo below the portal: the inherited default stays, for the one shipped node that relies on it, until its
  ddo_map carries the step on the master ontology.
- The error's `coordinates.inner_relation` is now `coordinates.inner_tipo`.
- The published value is unchanged: terms of one linked record joined by `, `, records by ` | `, each term
  falling back to another language by itself.

## Reason

The component is a step of the path, and a path is written in the `ddo_map`. As an option it was invisible to
whoever read the chain, and nothing said it was missing.

## Gates

`test/unit/diffusion_iconography_chain_native.test.ts` (end to end),
`test/unit/diffusion_ddo_fns.test.ts`, `test/unit/diffusion_frontier_scope_native.test.ts` LAW 5 (f).

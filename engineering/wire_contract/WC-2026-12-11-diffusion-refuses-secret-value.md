# WC-2026-12-11-diffusion-refuses-secret-value — a secretValue model (component_password) is never published

- **Date:** 2026-12-11 (RC deep audit RCY-319, owner ruling D3 2026-11-30; lane C6-RESOLVE).
- Code: `src/diffusion/resolve/secret_value_refusal.ts` (the rule), called from
  `src/diffusion/plan/compile.ts` `compileSourceChain` (every ddo), `src/diffusion/plan/rdf_compile.ts`
  (`process.var_uri`), `src/diffusion/resolve/default_value.ts` `defaultPublicationValue` and
  `src/diffusion/resolve/resolver.ts` `resolveComponentFnAtoms`.

## Shape before (PHP / previous TS)

A diffusion map naming `dd133` (or any `secretValue` model) compiled, and every run wrote the
stored Argon2id hash — or a v6 AES blob — into the public target (MariaDB, the public API, xml/rdf
files). Only a doc warning stood in the way. D3 says the value is never served raw by ANY door.

## Shape after (TS)

- The element does not compile: `diffusion.plan_compile_failed` with
  `field '<field>' (<label>): ddo tipo 'dd133' is a component_password — a secret value is never
  published (D3); remove it from the publication map` (an rdf `var_uri` the same, prefixed by its
  node).
- A plan that reaches the resolver anyway (built before the rule) throws `internal.invariant` at
  the value door: the record's field error, nothing written for that value.
- Refused, not masked: there is no public reading of a credential.

## Reason

Diffusion writes to anonymous readers; D3's "no door serves the stored slice" covers it.

## Gate reconciliation

`test/unit/secret_value_never_raw_native.test.ts` §'diffusion publication' (compile refusal for
every registry secretValue model + control; both value doors over the real sentinel row; red with
the refusal disabled). No parity fixture maps dd133; no re-harvest.

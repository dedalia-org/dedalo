# WC-2026-11-28-hierarchy-ensure-serialized — ensureHierarchy is one transaction under the registry row lock

- **Date:** 2026-11-28 (RC delta audit RCD-46, S3).
- **Decision:** DEC-12 (gated: `test/unit/hierarchy_ensure_concurrent_native.test.ts` —
  a `hierarchy1` twin at 900046 declaring the scratch TLD `zzhrc`, provisioned through
  `ensureHierarchy` itself, its root records and links then removed; swept after).
- **Shape before (TS):** `ensureHierarchy` (`src/core/ontology/hierarchy_state.ts`, the
  `tool_hierarchy` `generate_virtual_section` action without `force_to_create`, the
  installer's activation) read the registry row unlocked and ran each step as its own
  autocommit write. Step 5's root link rule (`pickRootRecord`) read "the section is
  empty" and minted; two concurrent ensures (a double-clicked Generate) both read empty
  and both minted — measured: 4 racers → 4 parentless roots in `<tld>1` — after which
  every ensure answered "root ambiguous" (WC-2026-11-22-hierarchy-root-link-rule).
- **Shape after (TS):** ONE `withTransaction`; its first statement takes the registry
  row `FOR NO KEY UPDATE` (the rebuild's lock order: registry row before anything
  provisioning locks) and the converge reads that locked row. A concurrent ensure on the
  same record waits, then reads the committed root locator and keeps it (its `applied`
  names no creation). A THROWN failure rolls every write of the converge back and clears
  the ontology-derived caches before re-throwing; a RETURNED `ok:false` (a blocker, a
  provisioning failure, root ambiguous) still commits what it wrote, as before. Joined
  to a caller's transaction (`rebuildHierarchy`, the installer) both are the caller's.
  Answer shapes unchanged.
- **Gate reconciliation:** no parity gate replays an ensure; no fixture change.

## Addendum 2026-11-28 — the root link rule also locks the TARGET section (RCD-46 review)

The registry row lock orders two ensures of ONE `hierarchy1` record only. Two records
declaring the same target section (a genuinely doubled registry, a foreign pairing —
`isOwnProvisionedSection`) both read "empty" and both minted; so did an ensure racing an
ordinary create in flight there. Now `ensureRootTerm`, before `pickRootRecord`, takes
`lockRootLink(target)`: the two-int advisory lock (`HIERARCHY_ROOT_LINK_LOCK_CLASS`
17580006, `hashtext(target)`), then the target's counter row `FOR UPDATE` (the allocator
holds it from a create's insert to its COMMIT, so the ensure then sees that record and
LINKS it). Lock order: registry row → target advisory → target counter row. Residual: the
first create ever in a section (no counter row yet) racing an ensure. Answer shapes
unchanged. Gate: the same file — two registry twins (900046/900047, same TLD) × 2 racers
with no counter rows → one root, both records link it; an uncommitted create held while
an ensure runs → the ensure blocks, then links that record. The gate's sweep now purges
the scratch records' activity rows and counter rows and asserts zero residue.

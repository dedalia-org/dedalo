# WC-2026-12-11-diffusion-hop-target-frontier — a relation hop never publishes a record its run may not read

- **Date:** 2026-12-11 (RC deep audit RCY-242 / RCX-197; lane C6-RESOLVE).
- Code: `src/diffusion/resolve/resolver.ts` (`frontierTargetAllowed` — the former
  `rdfLinkFrontierAllowed`, now shared and memoized per run; `resolveHop`; `ancestorChainOf`).

## Shape before (previous TS)

DIFF-C applied the two frontier keys (section grant, record scope) to records QUEUED for their own
publication and to rdf-inlined records only. The values a relation hop projects INTO ITS OWNER'S
row — a portal target's child columns, its term, its ancestors' terms — were read with no
principal: a project-scoped editor diffusing their record A/12 published the content of B/7 in a
project they cannot read, through the column that walks A's portal.

## Shape after (TS)

For a run with a principal that is not a global admin, every hop target (and every ancestor an
`add_parents` chain walks) passes the same two keys before it is read. A refused target
contributes NOTHING to the owner's row — no child value, no fallback locator (a later parser
would resolve it to the target's term), no frontier queueing — and leaves one
`[frontier] REFUSED … door diffusion.frontier` ledger line per target per run. The owner record
still publishes. Global-admin and principal-less (internal) runs: unchanged, byte-identical.

## Reason

The public tier must never carry what the run's principal cannot read; the frontier law covered
the rows a run emits but not the values it copies from one record into another.

## Gate reconciliation

`test/unit/diffusion_frontier_scope_native.test.ts` LAW 4 (scoped principal, no grant on the
linked section: the owner's portal columns are empty where the admin run's are not; refusal
ledgered). Mutant (hop check removed) → red.

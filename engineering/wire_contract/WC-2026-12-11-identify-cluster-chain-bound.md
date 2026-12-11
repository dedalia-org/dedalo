# WC-2026-12-11-identify-cluster-chain-bound — tool_identify cluster: bounded `max_chain_hops`, new `max_chain_hops_exact`

- **Date:** 2026-12-11 (RC delta re-audit `audits/2026-11-29_rc_deep/delta_reaudit/` RCY-084, S2;
  incomplete fix of RCX-029).
- **Decision:** delta REMEDIATION C9. DEC-12 gates: `test/unit/identify_graph_diameter.test.ts`
  (brute-force agreement, honest lower bound under a starved budget, work cap on a
  2000-cycle, the dense pool V = `CLUSTER_POOL_CAP_MAX`, top-k = `CLUSTER_NEIGHBOUR_TOP_K_MAX`,
  both legs, through `buildClusterGroups`), `test/unit/identify_cluster.test.ts`
  (*a caller cap past the ceiling is clamped at the engine door*).
- **Shape before (TS):** each cluster of the `tool_identify` `cluster` answer carried
  `max_chain_hops`, computed by a BFS from every member (O(V·(V+E))) on the shared event
  loop: one READ-level request (cap 2000, top-k 50) blocked the process 10–24 s. The pool
  ceiling (2000) lived only at the tool door.
- **Shape after (TS):** every cluster also carries `max_chain_hops_exact` (boolean).
  `max_chain_hops` is measured by iFUB within `CLUSTER_DIAMETER_WORK_MAX` adjacency visits
  (`src/ai/bounds.ts`); `true` = the exact longest chain (unchanged meaning), `false` = the
  budget ran out first and the value is a proven LOWER bound. The client shows `≥ n` and
  marks such a group as a chain to read. The pool ceiling is `CLUSTER_POOL_CAP_MAX`,
  clamped in `clusterRecords` (every door). The graph is integer-indexed; grouping rule,
  dedupe and every other field are unchanged.
- **Reason:** a READ must not stall every other request; a bound that cannot finish must
  say what it proved instead of guessing.
- **Gate reconciliation:** no parity gate covers tool_identify (TS-only surface).
- **Fixture interaction (DEC-14b):** none — no re-harvest.

---
title: Grouping a large set of records in the identification tool no longer freezes the server.
type: fixed
audience: user
date: 2026-12-11
wc: WC-2026-12-11-identify-cluster-chain-bound
---
To report how long the longest chain of resemblances in a group is, the identification tool's grouping measured it from every record of the group. On a large selection that held the whole server for 10 to 24 seconds, during which nobody else's request was answered. The measurement now has a fixed work limit. When a group is too large to measure within it, the tool shows the length as "≥ n", a proven minimum, and marks the group as a chain to read with care. The other results of the grouping are unchanged. See [using the identification tool](./using/tools/using_identify.md).

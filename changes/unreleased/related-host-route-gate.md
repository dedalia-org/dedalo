---
title: "The list of records pointing at a record needs access to that record."
type: security
audience: developer
date: 2026-12-06
breaking: false
wc: WC-2026-12-06-related-host-route-gate
---
`get_relation_list` and `related_search` now answer `perm.denied` when the caller cannot read
the record asked about, whatever the request's search object carries. A missing record gets
the same answer. Before, some request shapes listed who points at a record outside the
caller's projects, or revealed that a record did not exist.

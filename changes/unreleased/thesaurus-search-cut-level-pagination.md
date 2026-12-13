---
title: A thesaurus search answer now says which levels it cut, and how far each one goes.
type: changed
audience: developer
date: 2026-12-11
wc: WC-2026-12-06-tree-node-record-scope
---
A search tree shows at most 300 siblings per level and 5000 nodes in all. The answer now
carries `level_pagination`: for every level it cut, keyed by the parent's `ts_id`, the
level's `total`, `offset` 0 and the `limit` of leading positions it covers, so a client can
keep the level's pager and load the rest through `get_children_data`. A level under a
term the user may not see gets no entry: how many children it has is not theirs to know.

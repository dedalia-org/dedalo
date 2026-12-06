---
title: The thesaurus tree no longer shows terms of records outside the user's projects, and large trees can no longer stall the server from a search.
type: security
audience: user
date: 2026-12-06
wc: WC-2026-12-06-tree-node-record-scope
---
Opening a branch of a thesaurus or ontology tree, or searching it, showed every term under a
node, including records in projects the user does not belong to and records in sections they
cannot read. Those nodes are now left out (a branch still says how many children it holds),
and an ancestor shown only to place a search hit appears without its content.

A tree search now shows at most 300 neighbours per level and 5 000 nodes in all, and says when
it stopped early; before, one search on a large thesaurus could make the server build hundreds
of thousands of nodes.

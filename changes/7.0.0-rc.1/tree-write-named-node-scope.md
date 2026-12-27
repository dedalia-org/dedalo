---
title: The thesaurus tree no longer reveals which terms exist outside a user's projects when a move, a new term or a reorder names them.
type: security
audience: user
date: 2026-12-11
wc: WC-2026-11-28-update-parent-authz
---
Adding a term, moving a term or saving an order names a parent node. Before, a user
limited to some projects got different answers for a node that did not exist, one
outside their projects, one that was an ancestor of the moved term, or one that had
children, and could even hang a new term under a node they could not see in the tree.
Now the node must be one the user can see, and a node they cannot see answers exactly
like one that does not exist ("outside your scope"). Administrators who see every
record get the same answers as before.

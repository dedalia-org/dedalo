---
title: An editor can reorder thesaurus terms when some siblings are outside their projects.
type: fixed
audience: user
date: 2026-12-20
breaking: false
wc: WC-2026-12-20-save-order-scoped-slots, WC-2026-11-07-save-order-complete-list
---
Reordering the children of a term always failed with "the list of terms is out of date" when
one of its siblings belonged to a project the editor cannot see. The order is now checked
against the terms the editor sees. The visible terms swap the positions they already hold, and
the hidden ones keep theirs. If the visible terms have no distinct positions to swap, the save
is refused as outside your project scope and nothing changes; an administrator can reorder that
branch.

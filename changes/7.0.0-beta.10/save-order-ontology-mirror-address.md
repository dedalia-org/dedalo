---
title: Reordering thesaurus terms no longer changes the order of ontology nodes.
type: fixed
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-save-order-ontology-mirror-address
---
Dragging terms into a new order in a thesaurus, for example the children of
Spain in the toponymy, could also change the order of unrelated ontology nodes
whose codes happened to match the terms' numbers. Now a reorder copies the new
order into the ontology only when the reordered items are ontology nodes.

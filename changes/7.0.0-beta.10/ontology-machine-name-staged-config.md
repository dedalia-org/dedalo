---
title: Editing a machine name in the Ontology no longer blocks halfway — each field saves, and the node is applied once its configuration is complete.
type: changed
audience: admin
date: 2026-12-07
wc: WC-2026-11-04-ontology-machine-names, WC-2026-10-21-ontology-projection-guard, WC-2026-10-21-ontology-record-lifecycle, WC-2026-10-21-ontology-update-rebuild
---
A node's machine name spans several fields (the name, *Use machine name*, the model), and the
edit form saves one field at a time. Before, a change that passes through an incomplete state
was refused — turning *Use machine name* off on a node that has a name, for example, could not
be done in either order. Now each field saves, the answer carries a warning
(*machine-name configuration incomplete*), and the running ontology keeps using the node's last
correct definition until the record is complete again; a node that never had one is not
applied at all. Rebuilds, ontology updates and the inspect view list such nodes as **held**
instead of failing; publishing a release or exporting an ontology that still holds one is
refused, naming each node. Two changes stay refused because they would publish a wrong name:
a malformed name, and emptying the name while *Use machine name* is still Yes (set it to No
first). Automated conversions and removals of a linked value keep refusing any change that
would leave a node incomplete.

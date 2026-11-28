---
title: Deleting a hierarchy or ontology registry record now uninstalls its TLD all at once, or not at all.
type: fixed
audience: admin
date: 2026-11-28
wc: WC-2026-11-28-registry-delete-cascade-atomic
---
Deleting a record of the hierarchy or ontology registry removes the TLD it declares:
its ontology nodes, its ontology registry row and every node record. Before, each of
those steps was saved on its own, so an error halfway through left the TLD half
uninstalled: nodes gone, some records gone, the registry record still there, and a
forced rebuild refusing the result. Now the whole removal is one database
transaction: an error undoes all of it and the delete reports the failure, with
nothing changed. While it runs, the registry record is locked, so a concurrent edit
of its TLD waits for the removal to finish.

---
title: An Ontology node whose machine-name configuration is incomplete is now shown as such — in its edit form, in the tree, in the inspector and in the ontology tools.
type: added
audience: admin
date: 2026-12-07
wc: WC-2026-11-04-ontology-machine-names
---
Since each machine-name field saves on its own, a node can sit between two correct states.
That state is now visible wherever the node is worked on. The edit form shows a banner naming
what is missing (one line per problem, linking to each field to fix) and marks those fields
with a short hint that screen readers announce with the field; it turns into a "complete —
update the ontology to apply it" line once a save completes the configuration, and says when
the running ontology is still using the node's previous definition (**held**). The Ontology
tree marks the node's term, with the same explanation on hover or keyboard focus, and the mark
follows each inline save. The state is shown only to users allowed to read the machine-name
fields themselves. The
inspector's record information gains a configuration row (incomplete, held, not yet applied).
The ontology parser tool lists held nodes, each a link to its record; the ontology tool lists
the records it held in a run, each a link to the record to complete, and links the record
addresses in its other notes. How to change a node between a label and a machine name, step by
step: [Machine names in the ontology](./core/ontology/machine_names.md).

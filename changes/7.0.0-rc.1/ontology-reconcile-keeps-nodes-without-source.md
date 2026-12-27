---
title: The ontology repair no longer deletes the definitions an archive restore brought.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-ontology-nodes-without-source
---
An archive restored into an installation that does not have its ontology brings the definitions
without their source records. **Maintenance > Reconcile** (ontology), the `ontology_recover` script
and **Rebuild** in the ontology parser tool took every one of them for a leftover and deleted them,
which left the restored records with no definition. They are now named as nodes without a source
record and left as they are.

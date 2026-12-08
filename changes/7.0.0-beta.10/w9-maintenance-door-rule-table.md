---
title: The Maintenance area manual now lists who may run each operation, generated from the rules the server enforces.
type: fixed
audience: admin
date: 2026-11-30
breaking: false
wc: WC-2026-11-30-maintenance-door-superuser-flag
---
The Maintenance area page wrongly said every state-changing operation was reserved to the root user. In fact a global administrator or developer granted the maintenance area can run most of them. The page now carries a per-operation table, generated from the server's own rules, that says which operations need the superuser and which any maintenance administrator may run. Publication-host operations, deleting a code restore point and rebuilding the ontology recovery file are refused to anyone but the superuser before they start. See [Maintenance area](./core/areas/area_maintenance.md#who-may-run-each-operation).

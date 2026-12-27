---
title: A refused rebuild of the ontology recovery file can be accepted in the panel.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-11-30-recovery-file-generations
---
When the new recovery file would hold much less than the one it replaces, the **Create
'dd_ontology_recovery.sql' file** button of *Build database version* asks a second question that names
what would be lost. Before, the refusal could only be lifted by a request written by hand. An API caller
now receives the code `maintenance.recovery_shrink` for this refusal.

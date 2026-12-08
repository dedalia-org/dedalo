---
title: Installing a thesaurus whose top term is ambiguous (Spain, Cuba, France) no longer fails.
type: fixed
audience: admin
date: 2026-12-07
wc: WC-2026-12-07-hierarchy-import-root-section-id-1
---
Installing the Spain (`es`), Cuba (`cu`) or France (`fr`) thesaurus from Maintenance › Install hierarchies, or from the installer, failed with "root ambiguous": their data holds more than one term without a parent, so the engine would not guess which one is the top term. Shipped thesauri always keep their top term at record 1, so the import now links record 1 as the top term — when it exists and has no parent itself — and finishes with a warning that names the hierarchy and asks you to review it. Repairing a hierarchy from its record (Activate / repair) still asks you to choose the top term yourself.


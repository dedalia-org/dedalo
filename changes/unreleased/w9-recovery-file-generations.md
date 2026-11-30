---
title: Rebuilding the ontology recovery file keeps earlier copies and refuses a damaged ontology.
type: changed
audience: admin
date: 2026-11-30
breaking: false
wc: WC-2026-11-30-recovery-file-generations
---
The recovery file is what the offline ontology repair restores from, so rebuilding it can no longer destroy a good one. The file being replaced is kept (the newest three), and a build is refused, leaving the file as it was, when the current ontology looks damaged compared with the previous file: rows left out, the `dd` TLD empty, a TLD that held rows now empty, or a TLD that shrank below half. When a shrink is intended, rebuild with `accept_shrink`. Only the superuser can rebuild it. On a disk that cannot hard-link (an exFAT or FAT external disk, some network mounts) the replaced file is copied aside instead of failing every rebuild. See [Maintenance area](./core/areas/area_maintenance.md).

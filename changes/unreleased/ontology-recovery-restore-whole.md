---
title: The ontology recovery file restores whole or not at all.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-11-30-recovery-file-generations
---
Restoring the ontology recovery file worked only once: the second run failed because its table already existed, and a fresh install already has it. It now replaces the table in one step, and a damaged file leaves the current one as it was.

When a rebuild of the file is refused because the ontology shrank, the message says how to rebuild it anyway, and [the maintenance page of the manual](./core/areas/area_maintenance.md) explains when that is right.

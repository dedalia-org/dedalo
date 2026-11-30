---
title: Rebuilding the ontology recovery file never leaves the recovery slot empty, and a damaged counts file stops the rebuild.
type: fixed
audience: admin
date: 2026-11-30
breaking: false
wc: WC-2026-11-30-recovery-file-generations
---
The recovery file the offline ontology repair restores from is now replaced in one step, so a failure or power cut during a rebuild leaves the previous file in place. Its row-count record is written safely before the file is touched; if that record is missing, the newest kept copy's is used, and if it is damaged the rebuild is refused until you confirm with *accept shrink*. See [Maintenance area](./core/areas/area_maintenance.md).

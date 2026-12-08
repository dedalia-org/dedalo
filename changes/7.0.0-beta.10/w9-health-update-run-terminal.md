---
title: /health now says whether an update run is finished and which phase it is applying.
type: changed
audience: admin
date: 2026-11-30
breaking: false
wc: WC-2026-11-30-health-update-run-terminal
---
The `update_run` entry of `/health` carries `terminal` — true only once the run has ended — and, while a phase runs, `phase` with its kind and start time. A monitor or the Update code panel can follow a long data or ontology phase for as long as it takes, instead of guessing from a timeout. See [Updates](./administration/updates/index.md).

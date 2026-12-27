---
title: The root user's code update, data update, ontology update, backup and database build no longer wait behind other users' imports; one user may queue at most two maintenance jobs.
type: fixed
audience: admin
date: 2026-12-18
breaking: false
wc: WC-2026-12-18-maintenance-lane-operator-slot-and-cap
---
Maintenance work runs in a lane of two background slots. CSV, MARC21 and Zotero imports,
propagations, cache updates and acquisition previews share that lane with the root user's own
operations. A user could queue many large imports, and the root user's code update then waited
hours behind them.

Now the root user's operations have a slot of their own that no other job can take, and they
start ahead of every waiting job. Every other user may have at most two maintenance jobs waiting
or running (`DEDALO_JOB_LANE_MAINTENANCE_PER_USER`). A request over that limit is refused with a
message that says so, and nothing is queued. The user can start it again when one of their jobs
has finished.

---
title: Every activity-log entry of one password conversion run now carries the same run id.
type: changed
audience: admin
date: 2026-11-27
breaking: false
wc: WC-2026-11-19-maintenance-legacy-passwords-widget
---
The **Legacy passwords** panel converts accounts 25 at a time, and each batch writes its own entry to the activity log. Until now nothing in those entries showed which ones came from the same click. Now every entry of one run carries the same `run_id`, whether the run is one click on **Check** or **Convert**, or one `bun run dedalo:migrate-passwords` command, and the next click starts a new run with a new id. The command line prints the id, so you can find the run's entries in the log.

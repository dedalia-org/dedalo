---
title: The publication activity log now refuses a second row for the same record, and an updated installation removes any such duplicate rows after keeping a copy of each in update.log.
type: fixed
audience: admin
date: 2026-12-17
breaking: false
---
Every Dédalo table that stores records allows one row per record, except the publication activity log (`matrix_activity_diffusion`): new installations created it without that rule, although the database settings declare it. New installations now include it. An updated installation adds it in the background after the server starts, without stopping writes. If the log holds more than one row for the same record, the newest row is kept and each other row is first copied in full to `update.log` (the file `UPDATE_LOG_FILE` names), then removed; the server log says how many. To recover a removed row, take its copy from `update.log`: rows are removed in batches, and a copy stands for a removed row only when a later line says its batch was committed.

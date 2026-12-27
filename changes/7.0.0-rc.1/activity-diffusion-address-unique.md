---
title: The publication activity log now refuses a second row for the same record; an updated installation starts that log empty to get there.
type: fixed
audience: admin
date: 2026-12-17
breaking: false
---
Every Dédalo table that stores records allows one row per record, except the publication activity log (`matrix_activity_diffusion`): new installations created it without that rule, although the database settings declare it. New installations now include it. An updated installation adds it in the background after the server starts: because v7 is still in beta, the publication activity log is emptied to do so, and the server log says how many rows were removed. Its history of past publications and any pending unpublish retries are lost; the next publication starts the log again.

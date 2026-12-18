---
title: "`UPDATE_LOG_FILE` may name a directory, and its documentation is right."
type: fixed
audience: admin
date: 2026-12-18
---
The manual and `sample.env` asked for a directory, while the engine took the value as a file. With a directory set, every line of the update log was lost and only the server log said so. The setting is the path of a file; if it names an existing directory, the log is now written to `update.log` inside it.

---
title: An empty UPDATE_LOG_FILE now writes the update log to its default place instead of discarding it.
type: fixed
audience: admin
date: 2026-12-11
---
When `UPDATE_LOG_FILE` was present in `../private/.env` but empty, a data update wrote its
step-by-step log nowhere: every line of `update.log` was lost, and an operator resuming a failed
update had nothing to read. An empty value now means the same as no value: the log goes to
`<private>/update.log`. If an earlier update left no log on an installation with this setting,
that is why.

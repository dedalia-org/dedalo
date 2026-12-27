---
title: A save that changes very many related lists now answers sooner, and the remaining lists are updated in the background.
type: changed
audience: admin
date: 2026-12-17
breaking: false
---
Saving one record can change many lists built from other records at once — for example, the list of records that point at a thesaurus term used thousands of times. The save used to update every one of them before answering. Now it updates at most `OBSERVER_INLINE_TARGETS_MAX` of them itself (default 200); the rest are recorded as pending tasks in the same moment and a background job in the maintenance lane updates them after the save has answered (a server that stops first does it when it starts again). Until the job reaches a record, its list shows the value from before the save. A save that changes 2,000 such lists now answers in about 0.9 seconds instead of 2.9. The limit covers every kind of follow-up work a save causes on other records (lists, information fields, re-sorted lists, emptied fields), and the work that work causes in turn. When the save was made by the stand-alone MCP server and that process stops, the running server picks the pending tasks up within about a minute. See the configuration reference for the key.

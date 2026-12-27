---
title: A save carrying a very long list of changes is refused before it can stall the server.
type: security
audience: developer
date: 2026-12-13
wc: WC-2026-12-11-request-weight-budget
---
Each change in a save request reworked the whole list of values it applied to, so a single
request with thousands of small changes made the server work for seconds without answering
anyone else. The work a save batch costs now counts against the request's work budget; past it
the save is refused with `request.budget_exceeded` and nothing is written. Saves from the
application send one change at a time and are not affected.

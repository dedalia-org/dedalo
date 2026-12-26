---
title: The search console shows a value that contains `$1` as it was typed.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
The SQL shown by the search test tool of the maintenance area replaced placeholders inside the searched
texts too, so a text such as `cost $1` was shown wrong, and a few texts naming each other could exhaust the
memory of the server. The query that ran was always correct.

---
title: The list of a term’s indexations shows web addresses, maps, JSON and widget columns.
type: fixed
audience: user
date: 2026-12-24
breaking: false
wc: WC-2026-12-06-indexation-grid-column-gate
---
A column with a web address, a map position or an information widget was always empty in that list, and a JSON column showed `[object Object]`. They now show the same text as the other lists. A column of a component this version does not know is reported as an error instead of shown empty.

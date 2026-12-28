---
title: Update cache regenerates a component that is an alias of another.
type: fixed
audience: admin
date: 2026-12-23
wc: WC-2026-12-23-sweep-report-lines-bounded
---
*Update cache* answered OK for a selected alias (`component_alias`) without regenerating anything. It now regenerates the data of the component the alias stands for. *Update cache* and *Propagate data* list at most 100 problems of each kind and give the total count, so a run over a very large section no longer sends a report of many megabytes to the browser.

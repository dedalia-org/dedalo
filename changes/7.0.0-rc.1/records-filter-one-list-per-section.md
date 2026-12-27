---
title: Pressing Enter in a user's *Records* filter no longer stores the list twice.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
The first list typed for a section could be saved as two lists when Enter was pressed on a slow connection. The form then edited one of them and the engine applied both, so a list narrowed or cleared later still gave access to the first set of records. If a user reaches records the form does not show, clear that section's row, save, reload and repeat until it stays empty.

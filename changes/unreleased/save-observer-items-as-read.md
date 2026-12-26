---
title: Saving a field no longer returns the value of a calculated field the user may not see.
type: security
audience: user
date: 2026-12-23
wc: WC-2026-12-23-save-observer-items-as-read
---
When a saved field feeds a calculated one in the same record, the answer included the calculated value
without checking the user's permission on it. It now follows the same rule as opening the record.

---
title: A record number near the database limit can no longer stop a section from creating records.
type: fixed
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-explicit-id-ceiling
---
Importing a record with a number at the very top of the allowed range (for example 2147483647 in
a CSV id column) moved the section's record counter there. The counter never goes back down, so
after that no new record could be created in that section. Record numbers that high are now
refused. The engine also gains a check, for the import tools to use, that refuses an imported
number far above the section's current one unless someone confirms it.

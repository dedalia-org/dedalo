---
title: Saving a record that thousands of others point to no longer holds it locked while all of them are listed.
type: fixed
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-inverse-search-freeze-before-materialize
---
A field that mirrors the records pointing at it stops updating above 2,000 references. The server
still listed every referencing record while holding the target locked, and only then gave up,
sometimes inside a reader's request. It now stops looking after 2,001 references, refuses the
update straight away and releases the lock. Fields with 2,000 references or fewer behave as
before.

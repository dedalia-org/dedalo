---
title: Large update transforms no longer grow the server's memory with every record they rewrite.
type: fixed
audience: admin
date: 2026-12-13
wc: WC-2026-12-13-obligation-ledger-spill
---
A single transaction that rewrote many records, such as an ontology update's language or locator
move, kept the follow-up work for every record in the server's memory until it committed. Past
a fixed number of records that work is now kept only in the pending-task table and processed
from there after the commit, and cache invalidations are queued once per section instead of
once per record.

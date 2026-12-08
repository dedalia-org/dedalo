---
title: A record the semantic index failed to index is no longer forgotten after five attempts.
type: fixed
audience: admin
date: 2026-11-30
---
When indexing a record failed five times (the embedding service down, a broken section map), the
pending entry was deleted, and the record's search fragments stayed out of date with no trace
until someone edited it again. Now the entry is kept and retried every 30 minutes, after any fresh
work so it never holds up new edits; it is logged once when it parks, and the queue statistics count it (`parked`), so once the cause is fixed the record is
indexed without anyone touching it.

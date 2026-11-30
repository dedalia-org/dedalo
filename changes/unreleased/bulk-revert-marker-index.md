---
title: Reverting the revert of a very large batch run no longer freezes the server.
type: fixed
audience: admin
date: 2026-11-30
---
Undoing a revert of a run that created or wiped tens of thousands of records used to keep the
server busy for minutes while it worked out which records to bring back, so every other user
waited. That step now takes a fraction of a second, and the records come back exactly as before.

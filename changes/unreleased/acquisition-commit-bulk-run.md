---
title: An acquisition import can now be undone as one operation.
type: fixed
audience: user
date: 2026-11-30
wc: WC-2026-11-30-acquisition-commit-bulk-run
---
Importing a batch of auction lots or of journal publications created and changed many records
that were not recorded as one process, so a wrong batch could only be undone record by record.
Each batch is now one process in the Time Machine's process list and can be reverted as a whole.

Importing a batch again whose items were all imported already no longer leaves an empty process
behind in that list.

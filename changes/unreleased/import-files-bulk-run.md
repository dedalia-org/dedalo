---
title: A file import can now be undone as one operation.
type: fixed
audience: user
date: 2026-12-06
wc: WC-2026-12-06-import-files-bulk-run
---
Importing files created records and filled in their fields, but those changes were not recorded
as one process, so a wrong batch could only be undone record by record. Each file import is now
one process in the Time Machine's process list and can be reverted as a whole. An import in which
every file was refused or skipped leaves no empty process behind.

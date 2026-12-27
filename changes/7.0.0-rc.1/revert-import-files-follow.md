---
title: Reverting a file import deals with the files too.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-09-27-bulk-revert-undo-log
---
The revert put the field back and left the imported file in place, reporting an exact revert. A file imported into an empty field now moves to the deleted folder. Where the import replaced a file, field and file are left as they are and listed as not reverted (*media_replaced*). See [Time machine](./using/tools/using_time_machine.md).

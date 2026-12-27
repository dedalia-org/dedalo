---
title: MARC21 and Zotero imports no longer report a record as updated when none of its fields was written
type: fixed
audience: user
date: 2026-12-13
wc: WC-2026-12-13-mapped-import-row-verdict
---
When a MARC21 or Zotero import found an existing record but could write none of its fields — your profile does not allow editing them, or every value was rejected — the record was still counted as "updated". It is now reported as not updated, with one line per refused field and the line "no field of this record was written — record N was not updated", the same verdict the CSV import gives. Zotero no longer lists such a record among the records updated at their call-number, and does not attach the item's PDF to it.

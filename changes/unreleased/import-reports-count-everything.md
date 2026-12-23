---
title: Imports list and count everything they did not write, or wrote differently.
type: fixed
audience: user
date: 2026-12-23
wc: WC-2026-12-23-import-reports-count-everything
---
The MARC21 import said that the files were imported successfully even when it had refused some, or all, of them. The MARC21 and Zotero imports now say when not everything was imported and list each file, record and value left out; the page reloads only when you press the button of the report. The CSV report shows exact counts even when it lists only the first 100 problems.

Values that used to be stored in part, with no message, are now refused and listed: an incomplete MARC21 year such as `19--` or `199[8]` (stored as the years 19 and 199), a range with three dates, a number too long to be stored exactly, text written after the address of a link that already has its label, and different values in several languages for a field that has only one (only the last one was kept). A number that its field rounds is imported and listed as a warning.

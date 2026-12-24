---
title: Imports no longer lose part of a value without saying so.
type: fixed
audience: user
date: 2026-12-24
wc: WC-2026-12-23-import-reports-count-everything
---
- **Zotero**: names lost their particle and suffix ("Vincent van Gogh" was stored as "Vincent Gogh",
  "King Jr." as "King"). They are now stored whole; import the same references again to correct the
  records.
- **MARC21**: text in angle brackets in a formatted-text field (`lacks <title page>`, `<http://…>`) was
  read as markup: it was not shown, and it could cut off the rest of the note. It is now kept as text.
- **CSV**: a date or number cell whose item has none of the fields the component reads
  (`[{"value":"1990"}]` in a date) emptied the field and was counted as updated. It is now refused.
- **CSV**: digits in brackets in a text column (`[1987]`) are read as a list and lose the brackets. The
  report and the check before importing now say so, with the form that keeps them.

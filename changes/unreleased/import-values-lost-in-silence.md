---
title: Imports no longer lose part of a value without saying so.
type: fixed
audience: user
date: 2026-12-24
wc: WC-2026-12-23-import-reports-count-everything, WC-2026-10-03-save-refuses-malformed-value-shape
---
- **Zotero**: names lost their particle and suffix ("Vincent van Gogh" was stored as "Vincent Gogh",
  "King Jr." as "King"). They are now stored whole; import the same references again to correct the
  records.
- **MARC21**: text in angle brackets in a formatted-text field (`lacks <title page>`, `<http://…>`) was
  read as markup: it was not shown, and it could cut off the rest of the note. It is now kept as text.
- **CSV**: a date or number cell whose item has none of the fields the component reads
  (`[{"value":"1990"}]` in a date) emptied the field and was counted as updated. It is now refused.
- **CSV**: numbers in brackets in a text column (`[1987]`, `[12, 14]`) lost their brackets. They are now stored
  as written; to write a list of texts, quote them: `["1987"]`.
- **CSV**: a text or e-mail cell that holds Dédalo data with a damaged end (a raw export that lost a brace) was stored
  as that code. It is now refused and reported, and the record keeps its value.
- **Zotero**: an import run again after it was stopped said "staged file not found" of the PDFs the first
  run had attached. It now says that the record already holds them.

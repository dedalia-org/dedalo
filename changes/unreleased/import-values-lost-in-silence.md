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
- **CSV**: a JSON cell with one language key and a list (`{"lg-spa":["uno","dos"]}`) is read as an old export:
  the key is dropped and each element becomes an item. The report now warns about it and says how to keep the
  object whole.
- **MARC21**: a publication date that says more than one year (`1990-2000`, `1987?`, `1987 [i.e. 1978]`) was stored
  as its first year in silence. The report now lists each one with its original text.
- **MARC21**: a rule that takes the number of a text stored 0 when the text had no digits (`s.d.`). It is now
  refused and reported, and the record keeps its value.
- **Zotero**: a date marked as approximate ("circa") was stored as an exact date in silence. The report now says it.
- **CSV**: a coordinate written with decimal commas (`41,38, 2,17`) could be stored as another place. It is now
  refused, and the message asks for decimal points: `41.38, 2.17`.
- **RDF**: texts in CDATA sections were lost or cut, words were joined where a text held a comment or inline markup
  ("Coinof Rome"), and links written with an entity of the document (`&nm;emerita`) created terms with a false
  address. They are now read as the document states them.
- **MARC21**: a folder with more than 64 files was refused even when most of them were not `.mrc`. Only the `.mrc`
  files count now.

---
title: Reverting an import also takes back the file name, the duration and the PDF text its files wrote.
type: fixed
audience: user
date: 2026-12-23
wc: WC-2026-12-06-import-files-bulk-run
---
Bringing a file in can fill other fields of the record: the original file name, the duration of an
audiovisual file and the text of a PDF. An import wrote those outside its batch run, so reverting the run
left them changed, and kept the records the import had created. They now belong to the run: the revert
puts back what each field held before and removes the records the import created. This applies to the
files, Zotero and publications imports and the coin acquisition. Runs made before this version keep the
old behavior.

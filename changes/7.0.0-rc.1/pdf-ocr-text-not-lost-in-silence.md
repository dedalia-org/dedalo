---
title: The searchable text of a PDF read with OCR is no longer lost without a word.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-11-11-pdf-transcription-restored
---
- When the recognition of a page took too long, the page was left without text and the task ended as done. It
  now ends as an error that names the pages; the text of the others is saved.
- Building the web version again replaced the PDF that OCR had made searchable with the plain scan. The
  searchable one is now moved to the deleted files, and *Media versions* says that the new one has no text to
  search.

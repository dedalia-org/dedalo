---
title: The Local AI translator translates every value of a field, and an empty source is said to be empty.
type: fixed
audience: user
date: 2026-12-24
breaking: false
---
In a field with several values only the first one was translated, and the tool reported a completed translation. All of them are now translated and saved together, or none if one fails. When the source language holds no text, both translation tools now say that nothing was saved instead of *Translation completed*. A source holding only blank values no longer empties the target language when it is translated with Babel. See [Translate a field](./using/tools/using_lang.md).

---
title: Browser translation no longer turns a mark-shaped string inside an HTML attribute into markup.
type: security
audience: admin
date: 2026-12-20
breaking: false
---
The in-browser translator of the language tool hides Dédalo marks from the model behind numbered tokens and puts them back afterwards. It used to look for marks in the whole HTML string, attributes included, and put each one back as its raw text. A text value whose attribute held a mark-shaped string with a quote and a tag in it, such as a `title` with a note mark, came back as a live element. That element ran in the translation preview and was saved with the translation. Now only marks that sit in the text are hidden and put back. A mark-shaped string inside an attribute stays part of its tag, and any token found outside the text is put back escaped. Translations of ordinary texts are unchanged.

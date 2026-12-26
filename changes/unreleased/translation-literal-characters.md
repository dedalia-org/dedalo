---
title: Automatic translation keeps `<`, `>` and `&` as they are written.
type: fixed
audience: user
date: 2026-12-24
breaking: false
---
A text with a `<` followed by a letter or a number (`weight <5 g`, `<unknown mint>`) was cut at that point by the Babel engine, and the cut text was saved as a completed translation. The Local AI translator saved `&` as `&amp;` in short-text fields such as a title, and turned `C<AES>AR` into something else. Both engines now save these characters as written. Translations made before this version are not repaired: check those of texts that hold such characters. See [Translate a field](./using/tools/using_lang.md). The Local AI translator also keeps a leading *Translation:* the source text itself carries (*Translation: John Smith, 1950*), and the 「」 and 《》 marks of the source text; it removed them as if the model had added them.

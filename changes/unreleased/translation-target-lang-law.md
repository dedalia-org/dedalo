---
title: Automatic translation only writes a language the installation uses, into a translatable field.
type: fixed
audience: user
date: 2026-11-28
wc: WC-2026-11-28-translation-target-lang-law
---
The automatic translation of the language tools accepted any target language. A request naming a
language the installation does not declare stored a translation no screen could show, and a
field that is not translatable could receive a language-tagged copy. Such a request is now
refused before the translation service is called, and nothing is written. Translating into the
installation's languages, and the language versions of a transliterable field, work as before.

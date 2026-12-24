---
title: Import RDF writes texts without a language in the language it shows.
type: fixed
audience: user
date: 2026-12-24
wc: WC-2026-12-24-rdf-import-named-language
---
The *Default language* selector showed the language of the interface, but texts without a language
tag were written in your data language: with the interface in English and the data in Spanish,
English texts were stored as Spanish. The selector now starts at your data language, lists every
data language of the installation, and what it shows is what is written. It no longer changes the
languages of your session. Texts imported before are not changed: if your two languages differed,
check the language of the imported texts.

---
title: Texts in every language with a two-letter code are imported, published and transcribed under it.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-12-23-diffusion-published-values
---
Dédalo knew the two-letter code of 28 languages only. Now it knows it for every language that has one. An RDF import finds the texts in, for example, Estonian or Korean; an RDF publication with texts in them is no longer refused, and a language with no two-letter code, such as Asturian, is published under its three letters (`ast`); and an XML publication names the element of each language by that code (`et`, `ko`). If a program reads the published XML in one of these languages, check the element name it expects, and publish again so that all the files use the same one.

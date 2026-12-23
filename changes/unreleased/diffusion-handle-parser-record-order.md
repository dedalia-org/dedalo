---
title: Publication keeps the order of linked records when one part of a text has its own parser.
type: fixed
audience: developer
date: 2026-12-23
wc: WC-2026-12-23-diffusion-handle-parser-record-order
---
A column can be composed from several components, and one of them can have a parser of its own, for example a URI written as plain text. The linked records that held that component used to be published first, whatever their place in the record. They now follow the order in which they were catalogued. Publish the element again to correct columns already published.

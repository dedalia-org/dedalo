---
title: A vector database that is not UTF8 is refused instead of indexing damaged text.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-11-30-rag-store-unsupported
---
A vector database made by a plain `createdb` on a `SQL_ASCII` or Latin-1 cluster lost texts in silence. Indexing
now stops with `rag.store_unsupported`, and the server log gives the command that creates the database correctly.
Create it again and re-index: the index is rebuilt from the records.

---
title: The RDF import can no longer exhaust the server's memory or the database with a hostile linked-data document.
type: security
audience: admin
date: 2026-12-06
wc: WC-2026-12-06-rdf-reader-and-term-bounds
---
The RDF import now stops reading a document as soon as it holds more than 200 000 elements or
nests more than 256 levels, and a document it refuses no longer leaves its contents in the answer.
Before, one import of three addresses on a hostile site could take the server to several
gigabytes of memory.

A linked term that names more than 128 identifiers is reported as not matched and not created
without searching for any of them. Before, a hostile site could make one import run a hundred
thousand searches.

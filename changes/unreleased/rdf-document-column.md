---
title: A table column can hold the RDF of the record again
type: added
audience: developer
date: 2026-12-28
wc: WC-2026-12-28-rdf-document-column
---
In v6 a column could publish the RDF document of its record (for example, `nomisma_rdf` in the coins and types tables). v7 had no way to say it, and those columns were published empty. The new parser `parser_global::rdf_document` names an RDF element of the same diffusion domain, and the column holds the document that element writes to its own file. The definition of the column must be changed in the ontology before it has a value. See [Publish the RDF of the record in a column](./diffusion/parsers.md#publish-the-rdf-of-the-record-in-a-column).

---
title: RDF documents name the dataset by its own address
type: fixed
audience: developer
date: 2026-12-28
wc: WC-2026-12-28-rdf-typed-resource-base-iri
---
A property of type `entity_publication_uri` (for example, `void:inDataset`) added the number of the record to the address of the dataset, so the address did not exist: `http://nomisma.org/id/mib98223` instead of `http://nomisma.org/id/mib`. It is now the base address alone, as in v6. Publish the records again to correct the documents already published.

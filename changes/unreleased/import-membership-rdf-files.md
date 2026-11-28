---
title: RDF and media-file imports no longer write fields of another section.
type: fixed
audience: admin
date: 2026-11-28
wc: WC-2026-11-28-import-membership-rdf-files
---
The RDF import and the media-file import could write a value into a field that does not belong
to the record's section — an external ontology mapping a property to another section's field, or
a media import configuration naming one — where it was stored as hidden data that no form, list
or publication shows. The RDF import now skips such a property and says why in its report (fix
the ontology node it names); the rest of the import goes ahead. The media-file import refuses the
whole run before creating any record, naming the field and the section.

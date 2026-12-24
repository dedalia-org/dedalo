---
title: One imported record may name at most 1,024 different link labels.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-11-11-iri-import-label-frame
---
An import that finds or creates records by name locks each name until its record is saved. One cell with thousands of link labels could fill the lock table of the database server, and other users' saves then failed. A record that names more than 1,024 different labels, linked names or identifiers is now refused whole, with a line that says so, and the rest of the file is imported. The RDF import already had this limit. See [Import CSV](./using/tools/using_import_dedalo_csv.md).

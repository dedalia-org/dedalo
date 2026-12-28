---
title: Deleting a record can no longer remove a file outside the published-files folder.
type: security
audience: admin
date: 2026-12-20
breaking: false
---
When a record was deleted, its published per-record file (xml, json, markdown, rdf…) was removed from the folder named by the element's `service_name`, read from the ontology as it stood. Only publishing checked that name, so a `service_name` edited to something like `../../elsewhere` made a record delete remove a file outside the published-files folder. Publishing and deleting now read the name through one check, an invalid name is never turned into a path, and the file to delete must provably sit inside the published-files folder: a folder that is a link leading out of it keeps the delete pending instead of following the link.

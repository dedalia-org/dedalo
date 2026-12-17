---
title: Deleting all the records of a list now deletes only the records an administrator's own record list lets them see.
type: security
audience: admin
date: 2026-12-17
breaking: false
---
A global administrator can be limited to some records of a section by their user record's
record list. Their list showed only those records, but **Delete** on the whole list
(the multi-delete) searched the section again without that limit and deleted the hidden
records too. The multi-delete now selects exactly what the administrator's list shows.

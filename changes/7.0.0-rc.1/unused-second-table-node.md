---
title: A table node that is never published no longer blocks withdrawals of another section.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-11-30-source-table-one-owner
---
When a section had two table nodes in one publication element, only the first is published. If the second had the name of the table of another section, the deleted records of that other section were never withdrawn: Dédalo read the table as shared by both. Only the node that is published now counts as the owner of a table.

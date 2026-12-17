---
title: A record's edit view is always read as one record, whatever page size the request names.
type: security
audience: developer
date: 2026-12-17
breaking: false
wc: WC-2026-12-13-client-column-mode
---
A section read in edit mode is limited to one record. A request that sent a page size of `0`, a negative number or a non-number escaped that limit and was served 1000 records in edit mode, each carrying the full option list of every select field. Such a read now serves one record.

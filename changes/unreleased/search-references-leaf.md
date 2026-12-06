---
title: Opening the related records of a heavily cited record works for any number of records.
type: fixed
audience: user
date: 2026-12-05
wc: WC-2026-12-05-search-references-leaf
---
Clicking a section header in a record's related-records panel opens those records in a new
window. For a record cited by thousands of others (a mint, a place, a material term) the window
did not open: the request listed every related record and grew past the server's limit. The
window is now asked for "the records of this section that link to this record", a request of the
same small size whatever the number of records, and it shows exactly the records the panel lists.
Developers: the search API has a new `references` filter leaf for this question.

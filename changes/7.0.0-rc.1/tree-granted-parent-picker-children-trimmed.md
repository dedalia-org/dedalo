---
title: A thesaurus picker opened on a readable branch no longer shows the hidden fields of terms it may only pick.
type: security
audience: user
date: 2026-12-11
wc: WC-2026-12-06-tree-node-record-scope
---
When a term picker (a `view: tree` field) expanded a branch the user can read, a child term
that lives in a thesaurus the user may only reach through that picker came back with every
field the tree shows, not only what the picker's own configuration names. Such children are
now trimmed exactly as they already were under a branch the user reaches through the picker
alone.

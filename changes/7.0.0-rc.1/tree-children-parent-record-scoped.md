---
title: The thesaurus tree no longer reveals how many children a term outside your projects has.
type: security
audience: admin
date: 2026-12-17
breaking: false
wc: WC-2026-12-06-tree-node-record-scope
---
Opening a term's children in the thesaurus tree checked only that you could read the
section. A user limited to some projects could therefore ask for the children of a term
outside those projects and learn how many children it has, by trying one id after
another. The term itself is now checked against your projects as well. A term you may
not see answers exactly like a term that does not exist: no children and a total of 0.

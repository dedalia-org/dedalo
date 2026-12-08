---
title: Reverting a batch now records in Activity the records it deletes, and a parent gaining a child during its deletion is kept.
type: fixed
audience: admin
date: 2026-11-30
wc: WC-2026-11-28-record-delete-one-door
---
When *Revert the bulk process* deleted the records a run had created, nothing appeared in
Activity, and a deleted user or profile kept its permissions cached until they expired. Those
deletes now go through the same path as every other record delete: each one is logged in
Activity, permissions are refreshed at once, and a revert never removes an ontology or
thesaurus registry record (it is kept and reported as *created record kept*). Separately, a
term whose deletion was requested while someone linked a child to it is now kept with its
child, instead of being deleted and leaving the child without a parent.

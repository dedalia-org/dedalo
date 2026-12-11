---
title: The move_tld, move_locator and move_to_portal maintenance moves can no longer store a loop in a hierarchy.
type: fixed
audience: admin
date: 2026-12-11
---
A thesaurus parent field that points, through its parents, back to the record itself breaks
the tree. Every editing path already refuses such a loop. Three maintenance moves did not:
*move_tld*, when it renames a field onto a parent field or renames a section; *move_locator*,
when the records it moves land where an old link to a record that did not exist yet was waiting
for them; and *move_to_portal*, when it maps a field onto a parent field or links through a
parent field. All three now check the records they change. If the result would contain a loop, the whole definition file is refused and rolled
back, and the report names the record. That includes a loop that was already stored in a
record the move touches: repair it in the tree (cutting a loop still works) and run the move
again.

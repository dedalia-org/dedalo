---
title: A record move (move_locator) is no longer left half done when a record of the moved section is deleted during it.
type: fixed
audience: admin
date: 2026-12-11
---
Maintenance → *move_locator* moves every record of one section to another and then
rewrites every reference to them. If a record of the moved section was deleted while the
move ran, the move could stop early: part of the section moved, the rest stayed, and the
references to the records left behind were rewritten to records that do not exist — while
the report said the file applied cleanly. The move now locks each batch of records before it
moves them, keeps going until nothing of the section is left, and blocks new records of the
section from being created until it finishes. If any record of the section is still left
behind, the whole definition file is refused and rolled back, and the report says so.

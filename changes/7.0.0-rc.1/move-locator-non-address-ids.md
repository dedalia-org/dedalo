---
title: A record move (move_locator) no longer points a reference with an empty or zero record id at the newest record of the destination.
type: fixed
audience: admin
date: 2026-12-13
---
Maintenance → *move_locator* adds the destination's highest record id to the id of every
record it moves, and rewrites every reference to them the same way. A reference whose record
id was empty or `0` (left behind by an old import, for example) was read as `0`, so after the
move it pointed at the newest existing record of the destination, a record it had never named.
In a thesaurus that could make a term its own ancestor. Now a reference with an empty or zero
record id is left exactly as it was. A reference whose record id is null names no record:
it takes the new section and keeps its null id. Pending tasks follow the same rule. A
section that holds a record, a Time Machine entry or a history marker at an id below `1` is
refused before anything is written, because shifting those ids would land them on records
the destination already has.

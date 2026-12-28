---
title: Moving fields into a portal (move_to_portal) now updates everything that depends on the moved records.
type: fixed
audience: admin
date: 2026-12-11
---
Maintenance → *move_to_portal* copies chosen fields of each record into a new linked record
and empties them on the original. It wrote both records directly, so the values other
records derive from them (observer mirrors such as "used in" lists), the search index for
the assistant and the cached section data were not updated until something else touched
those records. Each moved record now goes through the same post-save steps as an ordinary
save. The new records are also stamped with the operator who ran the move instead of a
fixed system user, and large sections are read in batches (each batch locked while it is
moved) instead of all at once.
The values are moved as they are, never re-judged as new input: a moved link to a record that
was deleted long ago is kept (it is history, not a new link), and a derived list such as
"used in" is recalculated for each record instead of being copied, so neither stops the move.

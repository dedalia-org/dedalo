---
title: Saving an equivalence link in a large group no longer slows down with the square of the group's size.
type: fixed
audience: admin
date: 2026-12-16
wc: WC-2026-08-06-observer-equivalence-class-targets
---
When a record names many equivalents (for example coin types linked as equivalent), saving it
updates the "related records" list of every member of the group. Each member used to walk the whole
group again, so a group of a few thousand members could tie up the server for minutes on one save.
The group is now walked once per save. If the group changes while that save is still updating it,
the save updates the members a second time and counts `observers_equivalence_class_moved`.

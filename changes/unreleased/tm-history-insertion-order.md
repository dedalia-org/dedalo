---
title: A record's change history is ordered by when changes were saved, not by the clock time on each one.
type: fixed
audience: admin
date: 2026-11-30
---
History was sorted by its timestamp. That time is local and kept to the second, so a daylight-saving
change could put a later edit before an earlier one. The project-filter repair, which looks for the
value saved just before a record's projects were wiped, could then restore the wrong projects. The
history is now ordered by the order in which changes were saved.

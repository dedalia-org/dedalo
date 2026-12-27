---
title: The activity log now records every export under the section whose records were exported.
type: security
audience: admin
date: 2026-12-16
---
An export's activity entry (`DOWNLOAD`) named the section the request was labelled with, not the section its records came from. A user could label an export with a section every user may open and that the activity log does not record, and export the records of another section they can read without leaving any entry. Every export grid and every download of a built export file now writes one entry per section whose records it read, and the entry names the format the export actually used rather than the one the request asked for.

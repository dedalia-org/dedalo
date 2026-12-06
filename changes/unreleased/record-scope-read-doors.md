---
title: Users limited to some projects no longer see who is editing, what is being processed, or which colleagues are active in records outside those projects.
type: security
audience: user
date: 2026-12-06
wc: WC-2026-12-06-record-scope-primitive
---
Several small requests the interface makes in the background checked only whether the user
could open the section, not whether the record belonged to one of their projects. A user
restricted to project A could therefore learn that a record of project B existed and who was
editing it (the "in use" lock warning), see its background media jobs with the colleague's
name and the raw error text of a failed conversion, and place "in use" warnings on records
or fields they could not edit. These requests now answer the same refusal for a record
outside the user's projects as for one that does not exist; placing an editing lock needs
permission to edit that field.

The dashboard's activity chart now counts only the sections the reader can open, and shows
which users did the work only to readers of the Activity log (and administrators).

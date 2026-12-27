---
title: A user who may delete a record can delete it from the list, and can delete their own presets.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-11-28-record-delete-one-door
---
The trash icon of a list row answered "no permission" to every user who is not a global administrator,
although the same user could delete the record from its edit form. Deleting a saved search preset, an export
preset or a print layout failed the same way. One record is now judged as one record: write permission on the
section, and the record inside the user's projects. Deleting several records at once stays reserved to global
administrators.

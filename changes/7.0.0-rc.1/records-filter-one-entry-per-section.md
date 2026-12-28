---
title: Changing a section of the Records filter leaves one list for that section, the one shown.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
An `update` sent without the `id` of the stored entry added a second entry for the same section, and the server enforced both lists together: a user whose list you had just shortened kept the records you took out. The update now replaces the entry of that section. If a section already has two lists stored, the next change of its row, or emptying it, leaves only what the row shows.

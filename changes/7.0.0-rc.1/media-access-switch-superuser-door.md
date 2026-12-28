---
title: The maintenance manual now lists changing the media access mode as the superuser's operation, which it always was.
type: changed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-media-access-mode-superuser-door
---
The table "Who may run each operation" in the maintenance manual said any maintenance admin
could switch the media access mode (`off`, `private`, `publication`), but the switch has
always refused anyone but the superuser. The switch is now refused at the door, the table
says "the superuser", and a non-superuser receives the same "superuser required" answer as
every other superuser-only operation. The table also says when a reconcile APPLY is the
superuser's (a reconcile whose definition is root-only, such as the publication-host media
copy). Nothing changes for the superuser; delegated admins never had this switch.

---
title: Duplicating a record can no longer place the copy in a project the duplicating user is not a member of.
type: security
audience: admin
date: 2026-12-13
wc: WC-2026-12-13-tm-restore-added-locators
---
A duplicate copies the original's project assignments. A user could therefore duplicate a
record shared with another team's project and create a new record in that project, which
saving the assignment directly would refuse. Duplication now asks the same question as a save
or a Time Machine restore: when the original carries a project the user does not belong to,
the duplicate is refused with the same message and nothing is created. Global administrators
are not affected. The same applies to the owner of a saved search preset.

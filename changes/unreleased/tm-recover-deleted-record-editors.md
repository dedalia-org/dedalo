---
title: Editors can recover a deleted record from the Time Machine, and are told when some of its files could not be put back.
type: fixed
audience: user
date: 2026-12-16
wc: WC-2026-12-16-tm-section-restore-undelete-scope-media-notice
---
Recovering a deleted record from the Time Machine's list of deleted records was refused to everyone but global administrators, because the check of whether the record is one the user may edit looked for a record that, being deleted, was not there. The check is now made on the record as it comes back: a user with write permission on the section recovers a record of one of their projects, and a record outside them is refused and stays deleted, also when an older entry of its history belongs to one of the user's projects. Because recovering writes back every field of the record, the user also needs write permission on each field the recovered version holds; a field they may only view refuses the recovery, and the record stays deleted. When a recovered record's media files cannot all be moved back from the deleted folder, the record is still recovered and a message now says so (it reported success with no word); the files stay in the deleted folder, where an administrator can recover them.

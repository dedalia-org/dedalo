---
title: A Time Machine restore can no longer put a record, or a user, back into a project the restoring user is not a member of.
type: security
audience: admin
date: 2026-12-13
wc: WC-2026-12-13-tm-restore-added-locators
---
Saving a project assignment already refused a project the saving user does not belong to.
Applying an older Time Machine version, undeleting a record or reverting a bulk process
skipped that check: a user could put a record back into a project an administrator had
removed it from, or give themselves back a project that had been taken away. These restores
now ask the same question as a save and are refused with the same message; projects the
record already has are not re-checked, and global administrators are not affected. The same
applies to the owner of a saved search preset.

Wire contract: `WC-2026-12-13-tm-restore-added-locators`.

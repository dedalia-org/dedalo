---
title: A login name already used by another account can no longer be saved
type: security
audience: admin
date: 2026-11-28
wc: WC-2026-11-28-username-unique-on-save
---
Saving a Users record with a login name that another account already holds is now refused with "The username '…' is already used by another account: choose another one", and nothing is saved. This applies to every way a record is written: the edit form, imports, tools and Time Machine restores. Before, anyone allowed to edit a user record could give it another account's login name, and that account could then no longer log in, because a name that two accounts hold is refused at login. Login names that two records already shared before this change are left as they are: saving one of those records again is not refused, but the shared name still cannot log in until one of the accounts gets a different name.

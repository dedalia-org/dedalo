---
title: Administration and install pages no longer describe behaviour the engine does not have.
type: fixed
audience: admin
date: 2026-11-30
---
Several pages told you the opposite of what the engine does. They are corrected:
- [Upgrading](./install/upgrading.md#retired-configuration-keys) said a retired configuration key stops the server from booting, and listed 2 of the 7 keys. The engine renames such a key in `../private/.env` itself, and refuses only when the key is set in the process environment or the file is not writable. The table now lists every key, and a test keeps it complete.
- [Users and permissions](./administration/users_and_permissions.md) said `change_lang` needs a session, and left out the two password-recovery actions. The list of actions that run without a session is now complete, and a test keeps it equal to the server's.
- [Maintenance status](./administration/maintenance_status.md) gives the error code the server actually answers with.
- [Migrating from v6](./install/migrating_from_v6.md) said a green `/health` does not prove the migrations applied. A failed boot migration turns it red.
- [Backup](./administration/backup.md) described a "Make a publishing backup" button that does not exist, and a `../dedalo/config` folder that v7 does not have. The configuration lives in `../private/`.
- [Reverse proxy](./install/reverse_proxy.md) described a media cookie shared by the whole install and rotated daily. Each session has its own value, which stops working when the session ends.
- The operations guide said removing a user's profile ends their sessions. It does not: a profile, project or developer-flag change applies on the next request, and the media cookie lasts until the session ends. To cut access at once, change the password or deactivate the account.

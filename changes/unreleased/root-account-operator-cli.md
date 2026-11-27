---
title: Root's password is changed on the server with `bun run root:password`, which also ends root's open sessions.
type: security
audience: admin
date: 2026-11-27
breaking: false
wc: WC-2026-11-27-root-account-operator
---
Before, the only way to change the root password on a running installation was to compute an Argon2id hash by hand and write it into the database with SQL, and doing so left any root session that was already open still working. Now `bun run root:password`, run on the server as the installation's account, asks the new password twice, checks it against the password policy, stores it, and ends every open root session; `bun run root:password --end-sessions` only ends them. Each run is recorded in the activity log, never with the password. If ending the sessions fails, the command says so and exits with an error, and the log entry records the failure. The manual SQL stays documented as a fallback for when Dédalo itself cannot start — see [Changing the root password](./administration/users_and_permissions.md#changing-the-root-password).

Two related changes are visible to root in the application. Root's password field in its own account panel is now shown read-only, because the application never changes it. And restoring root's user record from the Time Machine now restores every field except the password, which stays as it is (a notice says so), where before the whole restore was refused. Only root can restore root's record.

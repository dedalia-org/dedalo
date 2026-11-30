---
title: The administration guide no longer tells you to reset a user's password in SQL.
type: fixed
audience: admin
date: 2026-11-30
---
An old warning in [Users and permissions](./administration/users_and_permissions.md) said that saving a password in the Users section did not hash it, and told administrators to set the hash in SQL instead. That has not been true for a long time. The SQL route also skips the password policy and the Time Machine, and it leaves every open session of that account working. The guide now says to set or reset a password in the Users section: the save checks the policy, stores an Argon2id hash, and ends the account's sessions, its media cookie and any pending recovery code.

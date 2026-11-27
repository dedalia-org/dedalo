---
title: A damaged stored password no longer makes the login fail with a server error.
type: fixed
audience: admin
date: 2026-11-27
breaking: false
wc: WC-2026-11-27-login-malformed-argon2-refused
---
Before, if a user's stored password looked like an Argon2 hash but was damaged (for example, edited by hand in the database or cut short in a restore), a login attempt for that account failed with an internal server error. Now the login refuses it with the same message as a wrong password, and the attempt counts towards the failed-login limit. The server log names the account by its id, never the stored value, so you can reset that account's password. Use `bun run root:password` if the account is root.

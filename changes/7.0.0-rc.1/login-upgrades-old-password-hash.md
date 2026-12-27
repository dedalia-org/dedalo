---
title: Accounts with an old, short password are brought to the current password storage.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
At login the server rewrites a password stored with older parameters. When the password
itself did not meet today's rules (too short, no capital letter…) that rewrite was refused at
every login and logged as an error, and the account stayed at the old parameters. The rules
now apply to new passwords only; the user keeps their password.

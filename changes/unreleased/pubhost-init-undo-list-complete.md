---
title: When the guided publication host install fails late, it still lists the accounts, databases and modules to undo.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
`init` prints the commands that undo what a failed run changed: accounts, groups, databases, owners and booleans. When the agent check or the pairing failed, the list was not printed at all, and it never held the Apache modules `init` had enabled. Both are there now, the newest change first. When `init` puts a change back itself and Apache keeps a module enabled, it says so instead of saying that everything was put back. It also disables the modules in the order Debian accepts.

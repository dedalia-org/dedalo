---
title: The guided publication host install no longer undoes or repeats work that was right.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
- An account whose name contains a word such as `key`, `auth` or `pass` made a finished step look refused, and `init` took the new agent code away.
- When an update failed and the previous code was put back, `init` ran and advised a `provision apply` that could only be refused. It now says so, and names the command that works.
- When an account is missing but a group already has its name, `init` says it first and gives the two commands that solve it, instead of failing at that step on every run.
- On a server set up with v7.0.0-beta.10, `init` finds the API v2 database configuration at its earlier place, so it no longer reports everything right while MariaDB is stopped, and no longer asks again for an account it already has.
- With SELinux, a file name containing a space no longer stops the check of the labels.

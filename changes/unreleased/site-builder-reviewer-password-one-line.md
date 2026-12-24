---
title: "Site builder: a password file with an empty line or a byte-order mark is refused."
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
A reviewer's password file that ended in an empty line, or was saved with a byte-order mark, gave a login that never worked, with no message. `apply` now refuses it and names the file. Write the password alone, on one line, and apply again.

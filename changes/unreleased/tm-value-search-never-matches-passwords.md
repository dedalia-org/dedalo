---
title: A Time Machine Value search or sort can no longer be used to guess a stored password hash.
type: security
audience: admin
date: 2026-12-13
wc: WC-2026-12-13-tm-value-filter-secret-free
---
Searching the Time Machine Value column compared the raw stored snapshots, so an administrator could find out a user's stored password hash, root's included, one character at a time from how many rows matched. Sorting by Value also placed a stored hash among known ones. Rows that hold a password (or a deleted user record that contains one) are now never compared: a Value search does not match them and a Value sort keeps them together, after every other row, in the order they were saved. Other deleted records are still searched by Value.

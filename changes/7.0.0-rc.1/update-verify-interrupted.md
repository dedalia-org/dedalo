---
title: An update interrupted while it verifies the result is completed, not rolled back.
type: fixed
audience: admin
date: 2026-12-24
---
If the server was stopped, or the database restarted, while an update checked its result, the update read this as a bad release. It put the previous code back, or asked for a database restore, although nothing had failed. It now keeps maintenance mode on and checks again: at once when it can, else at the next start.

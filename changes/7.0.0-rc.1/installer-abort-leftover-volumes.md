---
title: The Docker installer's undo no longer reports a volume as removed when Docker kept it.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
`--abort` printed *volumes removed* even when a container still used the database volume, then deleted the install record and the only copy of its password. It now checks what is left, names it with Docker's reason, and keeps the record so `--abort` can be run again. The System check also refuses to install over a database volume (`dedalo_pgdata`) an earlier instance left behind.

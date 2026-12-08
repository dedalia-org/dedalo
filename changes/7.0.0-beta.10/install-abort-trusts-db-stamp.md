---
title: The installer's run record now survives a power cut, and --abort checks the database itself before deciding whether to reset it.
type: fixed
audience: admin
date: 2026-11-30
---
The installer records each finished step in a run record (the plan and state files). A power cut could bring an older version of that record back, so `--abort` could think the database was never seeded: it skipped the database reset and the `--confirm-database` question, and reported "aborted" over a seeded database. The record is now written so a power cut cannot roll it back. `--abort` also reads the install stamp in the database: when the database carries this install's stamp it is treated as seeded, whatever the record says, so `--confirm-database` is required and the reset runs.

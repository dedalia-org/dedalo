---
title: "Migrating from v6: the manual gives a remedy that works for rows that did not convert"
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
A record that fails to convert does not stop the migration, and the database is then stamped 7.0.0. The guide said to run the migration again, but a stamped database is refused. It now gives the two ways that work: redo the migration from the backup the run took, or enter the listed values by hand on v7. The command it gives to search the log now also prints the records concerned. After a killed run, the guide says how to tell whether to run the migration again or only its last phases. See [After the run](./install/migrating_from_v6.md#34-after-the-run-what-to-check).

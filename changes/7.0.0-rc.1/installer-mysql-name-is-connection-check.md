---
title: The installer guide says what `--mysql-name` really does.
type: fixed
audience: admin
date: 2026-12-17
---
The installer reference and the multi-instance guide described `--mysql-name` as the database every publication writes to. It only names the database the installer's connection check opens; each publication names its own target database. The two guides now say so.

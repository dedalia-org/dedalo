---
title: Every stop of a publication-host init run ends with the command that runs it again
type: fixed
audience: admin
date: 2026-12-01
---
A `provision init` run that failed without leaving anything for you to do by hand (for example,
MariaDB stopped while init was asking for the database names) ended with the failed item and no
`then re-run:` command. Every run that stops now ends with that command, once.

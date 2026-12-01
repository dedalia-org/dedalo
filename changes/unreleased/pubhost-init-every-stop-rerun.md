---
title: Every stop of a publication-host init run ends with the command that runs it again
type: fixed
audience: admin
date: 2026-12-01
---
A `provision init` run that failed without leaving anything for you to do by hand (for example,
MariaDB stopped while init was asking for the database names) ended with the failed item and no
`then re-run:` command. Every run that stops now ends with that command, once.

The same holds for a stop while init reads the server (a command such as `apachectl -t` failing:
its message is now shown whole, every line, instead of cut before the cause), for a rolled-back
web-server change, and for Ctrl-C at a question, which printed "run the same command again"
instead of the command itself.

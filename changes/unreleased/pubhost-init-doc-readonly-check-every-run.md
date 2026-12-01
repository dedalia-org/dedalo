---
title: The publication-host init page says the read-only account check runs on every run
type: fixed
audience: admin
date: 2026-12-01
---
The `provision init` page said a later run that writes no API configuration asks MariaDB nothing.
The one-machine page and init itself check the account on every run: a run where you typed no
account reads it from the APIs' configuration files on this server. The init page now says this,
and names any configuration file init could not read.

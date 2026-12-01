---
title: A publication-host init re-run says again whether the database account can only read
type: fixed
audience: admin
date: 2026-12-01
---
The last screen of `provision init` names the MariaDB account the APIs use and whether it can only
read. On every run after the first it said nothing about it: init removes its own staging directory
(the one install.sh starts it in) before that screen, and reading the API's configuration file then
failed silently. The read no longer depends on that directory, so every run says it again.

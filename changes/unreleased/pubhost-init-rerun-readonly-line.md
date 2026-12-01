---
title: A publication-host init re-run says again whether the database account can only read
type: fixed
audience: admin
date: 2026-12-01
---
The last screen of `provision init` names the MariaDB account the APIs use and whether it can only
read. On every run after the first it said nothing about it: init removes its own staging directory
(the one install.sh starts it in) before that screen, and reading the API's configuration file then
failed silently. Init now leaves that directory as soon as it has checked it, and the read no
longer depends on it, so every run says it again. When the account cannot be checked (the file
cannot be read, or does not read as init writes it), the last screen names the file and why
instead of saying nothing.

---
title: A publication-host init re-run with MariaDB stopped says so, and never "everything is already right"
type: fixed
audience: admin
date: 2026-12-01
---
When MariaDB had stopped on an installed publication host, a re-run of `provision init` said
*everything is already right* and exited 0, while API v2's health check answered 503. Its advice
blamed the account: a password "typed here" and statements "init printed", although init had
created the account itself. init now reads the APIs' configuration files on the server. When they
read from this machine's MariaDB and it is not running, the run stops before anything and prints
the `systemctl enable --now` line. A MariaDB that is installed but stopped is no longer explained
as one to install. When MariaDB stops during a run, the last screen says that it could not be
reached, with the start command, instead of advice about the account.

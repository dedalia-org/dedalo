---
title: The installer no longer leaves its own fapolicyd rule file on the server.
type: fixed
audience: admin
date: 2026-11-30
---
On a RHEL-family server with fapolicyd running, `sudo sh install.sh` writes
`/etc/fapolicyd/rules.d/40-dedalo-installer.rules` so that the installer's own Bun (under
`/var/lib/dedalo-install/`) may run. That file stayed after the install, without a word, and it
also named the package cache of the account that owns the checkout. It is now for that run
only: `install.sh` says so when it writes it, removes it and has fapolicyd read its rules again
when the installer ends (a finished install, a refusal, Ctrl-C), and says that too. The installed
instance is not affected: it runs the Bun under `/opt/dedalo/bun/` through its own rule file,
`40-dedalo-instance-<instance>.rules`.

A server installed before this change still has the file. It is safe to remove:
`rm -f /etc/fapolicyd/rules.d/40-dedalo-installer.rules && fagenrules --load`
(the next `sudo sh install.sh` also removes it when it ends).

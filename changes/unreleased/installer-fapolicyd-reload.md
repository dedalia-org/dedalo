---
title: Installing the work system no longer restarts fapolicyd
type: fixed
audience: admin
date: 2026-12-01
---
On a RHEL-family server with fapolicyd running, `sudo sh install.sh` restarted fapolicyd twice
per install: once after writing its own rule file (`40-dedalo-installer.rules`) and once after
removing it. Each restart stopped fapolicyd for about a second and a half, and nothing on the
server was checked while it was down. `install.sh` now has fapolicyd reread its rules with
`fagenrules --load`, and the same fapolicyd process keeps running. Each time it checks that the
change took effect: its Bun may read the installer's code after the write and, if it could not
before, may not after the removal. Only where that does not work (`fagenrules` missing or failing, or the change not seen
within 5 seconds) is fapolicyd restarted instead, and a line says so and why. A check that gets
no answer within 5 seconds stops the run and says that the change is not confirmed, without
restarting fapolicyd.

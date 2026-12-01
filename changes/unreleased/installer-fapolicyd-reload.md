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
before, may not after the removal. This holds as well when an earlier run left its file behind:
the run waits until fapolicyd has read the new text. Only where that does not work (`fagenrules`
missing or failing, the change not seen within 5 seconds, or the check before the change giving
no answer) is fapolicyd restarted instead, and a line says so and why. A check that gets no
answer after the change — it does not finish, or fails for a reason other than fapolicyd's
refusal — stops the run and says that the change is not confirmed, without restarting
fapolicyd. The check runs from `/` with an empty Bun configuration, so a `bunfig.toml` in the
directory you run `install.sh` from is never read.

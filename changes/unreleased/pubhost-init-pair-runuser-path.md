---
title: provision init pairs again on Ubuntu 24.04 and every other supported system.
type: fixed
audience: admin
date: 2026-11-28
---
On a one-machine install, the pairing step of `provision init` failed with
*setsid: failed to execute runuser: No such file or directory* (exit 127). The step starts the
pairing as the account that runs Dédalo, with a minimal search path that has no `/usr/sbin`, where
`runuser` lives. Init now starts it by its full path. Until this fix, the workaround was to run the
printed pairing command by hand.

---
title: A Docker update run as root leaves `.dedalo.env` to its owner.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
The rewritten file belonged to root, so the account that runs the stack could not use it any more, and the host updater did nothing without saying why. The file keeps its owner and mode. `install-units --user` now refuses an account that cannot read it. If yours already belongs to root, give it back with `chown`.

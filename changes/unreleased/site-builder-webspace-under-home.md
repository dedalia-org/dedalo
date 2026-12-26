---
title: Site builder: a webspace under /home can be written by its service.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
The service of each instance ran with all of `/home` hidden, so an instance whose webspaces are
under `/home` (the default place) could not write them, although its unit listed them as writable.
The unit now shows it exactly those directories and hides the rest of `/home`; run
`provision apply` to install the new unit. A Dédalo checkout, a Bun, a workspaces root, a state
base or a configuration base under `/home`, `/root` or `/run/user` is now refused with the reason,
because the units that need them cannot see them there.

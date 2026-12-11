---
title: The developer route's serve check no longer hands the root password to its curl processes.
type: security
audience: admin
date: 2026-12-11
---
When the root password was given through `DEDALO_INSTALL_ROOT_PASSWORD`, the developer route's last step (the check that `bun run dev` serves) started each of its `curl` requests with the installer's original environment, password included, where the same user or root could read it. Those requests now get only the path, home and locale variables. Every process the installer starts is now given its environment explicitly.

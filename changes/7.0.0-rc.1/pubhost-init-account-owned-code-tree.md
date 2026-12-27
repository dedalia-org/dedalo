---
title: Publication host: init no longer removes or renames, as root, a code tree another account owns.
type: security
audience: admin
date: 2026-12-11
---
In the home layout the site account owns the home until init gives it to root. It could create
`host_agent.dedalo-init.new` (the name init builds the new code under), `.dedalo-init.prev`, or
the relocated `dedalo_host_agent` beforehand, and init — as root — removed or renamed that tree
by walking it by name. Whoever owns a directory in the tree can swap a name for a link to `/etc`
mid-walk and have root delete what the link names. Init now stops before acting when any of
those names, or the state root, exists and another account owns it, and every tree root removes
or renames must be root's alone — the tree and the directory it lives in — or it is refused whole,
nothing removed. A single file of root's in a root-owned sticky directory — the host map's
`contrib/`, which the publication group writes by design — is still removed: there no other
account can rename it, so `init --resume` can undo a hand-map seed. See [`code.install`](./install/publication_host_troubleshooting.md#init-code-install).

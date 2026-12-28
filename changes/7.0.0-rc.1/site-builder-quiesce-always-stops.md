---
title: Site builder: `provision apply` always stops the daemon before it re-owns workspaces
type: fixed
audience: admin
date: 2026-12-11
---
When `provision apply` moves a museum's sites to their own identities, or rebuilds a site's
agent home, it stops the daemon first so that nothing writes while files change owner.
Before, it stopped the daemon only if systemd reported it as running. A daemon that had just
crashed and was waiting to restart was missed, and systemd could start it again in the
middle of that work. Now the daemon is always stopped, which also cancels a pending restart.
The run also checks that no process of the service user is left. If one is, the run halts
before it changes anything, as it already did for the earlier owners.

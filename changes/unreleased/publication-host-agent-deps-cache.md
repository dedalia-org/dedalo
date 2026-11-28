---
title: The one-machine publication-host install no longer fails with *a symlink is absolute, dangling or leaves the source* under node_modules/.cache.
type: fixed
audience: admin
date: 2026-11-28
---
On a work system installed by the code updater, the **Install on this server** block of
**Maintenance › Publication hosts** first installs the agent's dependencies. That step let
Bun keep its download cache inside the tree (`publication/host_agent/node_modules/.cache/`),
because the account that runs Dédalo has no home of its own. The cache is made of absolute
symbolic links, so `install.sh` refused the whole source.

The step now keeps the cache in a temporary directory outside the tree and removes it, and
uses the same install arguments as the kit build. A tree that still holds the old cache is
shown as not ready, and the step removes it. If you already hit the error, copy the block
again and run it.

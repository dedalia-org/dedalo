---
title: Docker image update (build mode) always puts your branch back when an update does not succeed, and a dead update's lock no longer blocks the next one.
type: fixed
audience: admin
date: 2026-12-11
---
`deploy/dedalo-image-update.sh` in `build` mode checks your stack checkout out at the release before it builds. Until now only a refused or failed build put it back: a third-party image pin that could not be pulled, a pin that could not be written, or a Ctrl-C or timeout during the backup or the build left the checkout detached at the release. The next update then took that release commit for your checkout, and its rollback went back to it instead of to your branch. Now the script writes where your checkout was before it moves it, and every outcome except a healthy update puts your branch back; a run killed with no chance to do so (`kill -9`, a power cut) has it put back by the next run or by `--recover`, which the host updater runs on its own. A run interrupted before it re-pinned `DEDALO_VERSION` now reports *failed / interrupted*.

The update lock (`.dedalo-image-update.lock`, and the host updater's own) is now taken over safely when its run is dead: exactly one of several runs starting together takes it, and on Linux a lock a power cut left empty is taken over after a minute instead of blocking every later update until removed by hand; a background process an update leaves behind (git's own maintenance after a fetch) no longer keeps the lock after the update ended. A `--recover` that refuses a marker (a pin changed by hand, an unreadable marker) now keeps the rollback image it names. See [Upgrading a Docker installation](./install/docker.md#upgrading).

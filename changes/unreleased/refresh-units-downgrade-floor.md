---
title: The installer no longer copies an older release's root-run scripts over newer ones.
type: security
audience: admin
date: 2026-11-30
wc: WC-2026-11-28-units-refresh-verb
---
Every time the installer copies the root-run scripts into `/opt/dedalo/instances/<i>/bin/`, during an install or with `--refresh-units`, it now also writes `bin/.release`, a root-owned record of the release they came from. Both refuse to copy the scripts of an older release over it, so an account that took over the instance's service user can no longer make root go back to scripts without a later fix by showing an older version in the instance's build stamp. To go back on purpose, add `--allow-downgrade` to the `--refresh-units` command. See [`--refresh-units`](./install/installer_reference.md#-refresh-units-the-one-maintenance-verb).

The record also names the build, so on the developer channel, where several builds share one version, an older build of the same version is refused too: a different build passes only when its commit is dated later than the recorded one.

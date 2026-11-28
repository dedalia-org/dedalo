---
title: Re-rendering an instance's units is the installer's `--refresh-units` verb: root never runs a file of the instance folder.
type: security
audience: admin
date: 2026-11-28
breaking: true
wc: WC-2026-11-28-units-refresh-verb
---
Before, the commands the engine told an administrator to run as root — re-rendering the systemd units after an update, re-staging the root-run backup and watchdog scripts — ran a script from the instance's own folder, which the instance's service user can change. Root now runs only a release archive that the installer verified against its published checksum and staged in a folder only root can write: `sudo sh install.sh --release "$URL" --release-sha256 "$SHA" -- --route production --instance <i> --refresh-units`. The verb refuses an archive of another release than the instance runs. The Maintenance panel's update check, the boot refusal and the installer all name this command. The salt read-back command is now run as the service user (`sudo -u <service user> grep …`). On a host set up by hand, the pages now copy the root-run scripts and the unit files from a root-owned copy of the release verified against its checksum, never from the instance's folder. **Action needed:** replace any saved or scripted `sudo bun run <dir>/dedalo/scripts/ops/host_units_refresh.ts` with the verb; that script is removed. See [Running several instances](./install/multi_instance.md) and the [installer reference](./install/installer_reference.md).

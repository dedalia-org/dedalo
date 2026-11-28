---
title: An update on a hand-deployed instance no longer offers a units re-render command that cannot run.
type: fixed
audience: admin
date: 2026-11-27
---
On an instance set up by hand rather than by the installer (its systemd unit, such as
`dedalo-ts@example.org`, is not one the installer makes), the update's last check used to offer
`host_units_refresh.ts`, which always refused it. It now says the systemd units are managed
by hand, that the update never writes `/etc/systemd`, and that before adopting this
release's `dedalo-ts@.service` (`ProtectSystem=strict`) the instance's own drop-in must
open `ReadWritePaths=` for its writable folders, or the instance runs read-only. On an
installer instance the offered command now names the instance from its running unit, not
from its folder.
The hand-managed guidance is now also written to the server log, and a command whose instance
could not be told (`--instance <i>`) is shown for you to complete, never as a ready-to-run line.

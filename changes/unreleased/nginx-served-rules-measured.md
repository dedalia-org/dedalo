---
title: On nginx, an update that changes the media rules now says that nginx still serves the old ones, and --refresh-units copies them.
type: security
audience: admin
date: 2026-11-30
breaking: false
---
On an instance the installer set up with nginx, the site includes root-owned copies of the media rules the engine generates. An update rewrote only the engine's files, so a release that fixed the media gate never reached nginx. Every status, including the Maintenance panel's media control, still called the gate current. Three changes close that gap. The update's `host_units` check now reads the copies nginx includes, and when one is older than the rules the release generated, it offers the instance's `--refresh-units` command. The media control panel shows a new row, *nginx served rules*, marked outdated and naming that command. `--refresh-units` now also copies the rules again (validated) and reloads nginx; when the nginx test fails, it keeps the previous copies and reports the failure. See [Re-rendering the units](./install/multi_instance.md#re-rendering-the-units).

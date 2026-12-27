---
title: Site builder: `provision` says "converged" only when the running programs have loaded what is written
type: fixed
audience: admin
date: 2026-12-23
---
A `provision apply` that wrote a file and stopped before the restart or the reload (or whose web-server
configuration test failed) was followed by a run that said "converged" and exited `0`, while the daemon or
the web server still ran the old configuration. A `provision remove` stopped at the same point reported
"decommissioned". The provisioner now records what each program last loaded and repeats the missing step
until it is done, and a run stopped at any point is finished by the next one, including the archive of a
removed site's agent state. Two faults of a declaration with `serving.preprod.enabled: false` are fixed as
well: it could enable a draft virtual host that was never written, which made the web server refuse its
whole configuration, and draft virtual hosts already on the host went on being served with nothing
reporting them.

The first `provision apply` after this update has no such record yet, so it restarts the agent sockets and
the daemon and reloads the web server once, also on a host where nothing else changed. The restart ends the
agent sessions that are open: run it when nobody is building.
See [Apply](./administration/site_builder.md#4-apply).

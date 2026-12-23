---
title: "Site builder: the provisioner refuses two sites with one hostname, and removes the units of retired sites."
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
A domain or alias equal to another site's preview name (`pre.<domain>`) was accepted, and one of the two sites was never served. `provision remove` left the sockets and units of a site already taken out of the declaration enabled while it reported the instance decommissioned. Sites are now built with the `bun` the declaration names, not with whichever the service finds.

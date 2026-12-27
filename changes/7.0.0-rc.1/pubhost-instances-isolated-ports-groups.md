---
title: Publication host — several instances on one server can no longer take each other's API v2 or agent listener, share a group that opens the other's credentials, or pass another instance's answer off as a healthy release.
type: security
audience: admin
date: 2026-12-11
breaking: true
---
When one server runs several publication host instances, each one's Publication API v2 now
listens only on its own unix socket, under `/run/dedalo_publication_v2/<instance>/`, and so does
the test copy of a new release (see the API v2 unix socket entry). No instance can listen in
another's place. Where systemd is built for it, it also refuses the v2 services any network
port (RHEL 9 and Ubuntu 24.04 ignore that line). The units now need systemd 249 (every
supported system ships 252 or newer).
`provision check`/`apply` refuses two instances whose agents listen on the same local TLS port,
whichever instance is applied second. It also refuses an instance whose v2 group, or the group
that opens its agent socket, is held by another instance's accounts, compared by group id (a
user's own group included), in both directions.

Installing or rolling back a v2 release now proves that the health answer came from that
instance's own service: if anything else answers on its socket, the release is refused as
unhealthy instead of being reported installed. Every v2 install and rollback also stops any
test copy left running, including one whose stop failed earlier.

**On update:** an instance whose v2 group or agent socket group is also held by another
instance's accounts is now refused. Give each instance groups of its own, then run
`provision apply` again.

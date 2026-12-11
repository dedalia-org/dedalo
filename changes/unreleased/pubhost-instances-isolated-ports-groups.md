---
title: Publication host — several instances on one server can no longer take each other's local ports, share a group that opens the other's credentials, or pass another instance's answer off as a healthy release.
type: security
audience: admin
date: 2026-12-11
breaking: true
---
When one server runs several publication host instances, each one's Publication API v2 now
owns a fixed set of local ports: its v2 port and the four ports right above it, where a new
release is test-started. The agent may start that test copy only on those four ports, and
`provision check`/`apply` refuses two instances whose ports meet — whichever instance is
applied second (a loopback agent listener counts too). systemd enforces it as well: each
instance's v2 service may bind only its own port and its test copy only those four, so the units
now need systemd 249 (every supported system ships 252 or newer). The setup panel and `init` now
propose a v2 port five above the instance before it (3100, 3105, 3110…) instead of the next one.
`provision check`/`apply` also refuses an instance whose v2 group, or the group that opens its
agent socket, is held by another instance's accounts, compared by group id (a user's own group
included), in both directions.

Installing or rolling back a v2 release now proves that the health answer came from that
instance's own service: if another process answers on its port, the release is refused as
unhealthy instead of being reported installed. Every v2 install and rollback also stops any
test copy left running, including one whose stop failed earlier.

**On update:** a second instance declared with a v2 port inside the first one's four test
ports (for example 3100 and 3101) is now refused; give it a port at least five above the other
(3105), then run `provision apply` again.

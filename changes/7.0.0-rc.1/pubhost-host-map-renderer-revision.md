---
title: Publication host: an older instance can no longer roll back the host-wide nginx map renderer.
type: fixed
audience: admin
date: 2026-12-11
---
On a host where several publication-host instances share the nginx map, root runs one copy of
the map renderer, installed by whichever instance's `provision apply` ran last. When two
instances ran different agent versions of the same map format, each apply replaced the copy
with its own code, so an older instance could undo a renderer fix. Each copy now records a
revision, and `apply` replaces it only with a newer one. If two copies claim the same revision
but differ, `apply` leaves the installed one in place and `check` reports it. Upgrade every
instance on a host together: an agent older than this release still decides the old way.

---
title: Site builder: after an engine update, `provision` restarts the daemon onto the new code
type: fixed
audience: admin
date: 2026-12-23
---
An engine update replaced the site builder's code on disk, but its daemon went on running the old code and
`provision check` said "converged". Now `check` reports it and `provision apply` restarts the daemon. The
restart ends the agent sessions that are open: run it when nobody is building.
See [The commands](./administration/site_builder.md#the-commands).

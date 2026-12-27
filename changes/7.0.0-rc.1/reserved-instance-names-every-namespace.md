---
title: An instance name that Dédalo already uses beside the instances' directories (`sites`, `media`, `code`…) is refused.
type: fixed
audience: admin
date: 2026-12-11
---
The installer already refused instance names that are directories of its own state root
(`acme`, `instances`, `bun`…). Every other directory an instance's name lands in is shared too,
and some hold fixed names Dédalo ships: an instance named `sites` would have taken over the
site builder's socket directory `/run/dedalo-sites/` and had it removed whenever it stopped, one
named `media` the hand-installed layout's `/srv/dedalo/media/`. The installer now also refuses
`backups`, `client`, `code`, `egress`, `geoip`, `media`, `ontology`, `private` and `sites`, and
says so when you type one. The same rule holds wherever an instance name is read (`--refresh-units`,
the code update's units step): an instance installed under one of these names during the beta must be
reinstalled under another.
See [Several instances on one host](./install/multi_instance.md#the-named-instance-model).

---
title: Installs already on v7 run a one-time command so presets with no owner stay shared.
type: changed
audience: admin
date: 2026-12-13
breaking: true
wc: WC-2026-12-13-search-preset-ownership
---
Presets now belong to their owner. This covers saved searches, export presets, layout-map presets and layout templates. Other users see a preset only when it is marked public, and a preset with no owner is no longer public by that alone. Before, every preset was readable by everyone, so presets with no owner were shared in practice. If your install was upgraded to v7 before this release, run `bun scripts/share_ownerless_presets.ts --user <global admin id>` once, check its list, then run it again with `--apply`. Those presets are marked public and stay visible to everyone. Each change is recorded in the Time Machine. Users' editing presets are never touched. Installs migrated from v6 after this release don't need the command. See *Upgrading → One-time data update — presets with no owner*.

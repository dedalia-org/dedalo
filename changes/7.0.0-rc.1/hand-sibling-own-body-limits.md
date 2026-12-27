---
title: A hand-installed instance whose body-size limits were raised, as Check config asks, no longer blocks shared unit template upgrades.
type: fixed
audience: admin
date: 2026-12-11
---
Raising a body cap on an instance [installed by hand](./install/manual_install.md) means raising its web server's limit and the `DEDALO_PROXY_BODY_LIMITS` line in its server drop-in, as Check config says. The installer compared that drop-in with the page's default line, so every other instance's `--refresh-units` kept the host's unit templates at an earlier release, and the remedy it gave put the default line back and turned Check config red again. A hand-installed instance is now judged with its own `DEDALO_PROXY_BODY_LIMITS` line and the runtime its `ExecStart=` runs. The configuration reference also no longer says a hand-installed host has no such line.

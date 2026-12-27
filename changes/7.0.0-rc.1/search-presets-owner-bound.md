---
title: Saved search presets are now private to their owner unless marked public, and a public preset can be changed only by its owner.
type: security
audience: user
date: 2026-12-13
breaking: false
wc: WC-2026-12-13-search-preset-ownership, WC-2026-12-06-preset-owner-locator
---
Any user who could open the search presets could also list, load, overwrite or delete every other user's saved searches; only the search panel's own "public" filter hid private presets, and the server did not enforce it. Now a preset is listed and loaded for its owner, for the user who created it, and — when marked public — for everyone; saving over a preset or deleting it is refused for anyone but its owner (a global administrator can still manage all presets). The same applies to the owner field: a preset can only be assigned to the user who saves it. See [security](./core/system/security.md).

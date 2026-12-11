---
title: The map tile relay refuses animated PNG and WebP images, as it already did animated GIFs.
type: security
audience: user
date: 2026-12-11
wc: WC-2026-12-06-tile-gif-frame-walk
---
A map tile is one picture. The tile relay already refused an animated GIF, because each frame costs the browser a full decode, but an animated PNG or an animated WebP with thousands of frames was relayed to every viewer of the record. Animated images of every type are now refused like the GIF, and the map shows the tile as unavailable.

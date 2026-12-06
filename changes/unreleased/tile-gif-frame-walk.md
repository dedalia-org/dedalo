---
title: The map tile proxy now measures a GIF by its picture, not only by its declared screen, and no longer relays animated GIFs.
type: security
audience: admin
date: 2026-12-06
wc: WC-2026-12-06-tile-gif-frame-walk
---
A map tile in GIF format could declare a small size while holding a huge picture, which the
browser would still decode and which could freeze the page of everyone opening the record. The
tile proxy now reads the picture inside the GIF and refuses it when it is too large. Animated
GIFs are not map tiles and are no longer relayed.

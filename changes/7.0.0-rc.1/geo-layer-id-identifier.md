---
title: A map layer's id must be a number
type: security
audience: user
date: 2026-12-13
wc: WC-2026-12-13-geo-layer-id-identifier
---
A geolocation field's layers carry an id, which the map shows as the layer's name. Any
value was accepted, so an editor could store markup there that every other user's map then
displayed. A layer id must now be a whole number (0 or more); a save or import naming any
other value is refused and nothing is written.

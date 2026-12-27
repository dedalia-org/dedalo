---
title: Choosing a place no longer erases the shapes drawn on the record's map, and asks before moving a map you positioned yourself.
type: fixed
audience: user
date: 2026-12-12
---
Where a place field (for example a location picked from the toponymy thesaurus) moves the record's map, picking a place used to replace the whole map value with the place's: the shapes drawn on that record's map were deleted on save, and a position set by hand was overwritten without warning.

Now only the place's position and zoom are taken. The record's drawn shapes, tile layers and legend are always kept. If the map is still at a default position (empty, the configured default view, or a position taken from a place), it moves silently as before; if someone positioned it by hand, the editor asks whether to **Replace** that position or **Keep** it, once per picked place: refreshing or reordering the places does not ask again. See [component_geolocation](./core/components/component_geolocation.md#notes).

---
title: An applied search preset survives a reload, and its row stays marked.
type: fixed
audience: user
date: 2026-12-24
breaking: false
---
After applying a preset, a reload or a return to the list opened the search panel with the previous conditions while the list was still filtered by the preset. The preset is now kept as the current search. Its row stays marked when the list of presets is drawn again.

Applying a preset whose conditions are empty cleared the search panel. The panel now keeps its conditions, and a notice says there is no data.

---
title: Export presets, layout presets and layout templates are private to their owner unless marked public.
type: security
audience: admin
date: 2026-12-13
breaking: true
wc: WC-2026-12-13-search-preset-ownership
---
Saved search presets were already private to the user who owns them, unless marked public. The other presets built the same way — the export presets, the layout-map presets and the layout templates — were not: any user who could open them could list, open, change or delete another user's preset. They now follow the same rule: you see your own presets and the ones marked public, and only the owner (or a global administrator) can change or delete them.

A preset with no owner is no longer visible to everyone. It is shared only if it is marked public. **Check before updating:** if your users rely on ownerless presets that everybody used to see, mark them public (the "Public" field) as an administrator, or they will be visible only to administrators and to the user who created them.

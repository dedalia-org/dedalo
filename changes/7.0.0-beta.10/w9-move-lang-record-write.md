---
title: Moving a component's language now behaves like any other save, and a locator move no longer overwrites a concurrent edit.
type: fixed
audience: admin
date: 2026-11-30
breaking: false
wc: WC-2026-11-30-move-lang-record-obligations
---
After a language move (`move_lang`), lists, search indexes and calculated fields now show the moved language straight away instead of after a restart, and the move runs in batches, so a large installation is not put at risk. A record whose history already holds the target language is refused and reported, so two languages' histories are never mixed. A locator move (`move_locator`) run while people are editing no longer discards a save made during the move, and its moved and re-pointed records now refresh lists, search indexes and calculated fields the same way. Both moves now refuse to run without the operator who started them, so every change they make is attributed to that person. See [Maintenance area](./core/areas/area_maintenance.md).

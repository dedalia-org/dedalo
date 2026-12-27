---
title: Time Machine previews show older record notes (frames) exactly as a restore would bring them back.
type: fixed
audience: user
date: 2026-12-20
wc: WC-2026-12-20-tm-preview-legacy-frames-one-predicate
---
Older data-frame entries (the notes and ratings attached to a value) that do not name the field they belong to were handled one way by the Time Machine preview and another way by the restore. A preview of a deleted or archive-restored record could hide such entries that a restore brings back, and could show today's entry beside the historical one. The preview now shows exactly what a restore would write.

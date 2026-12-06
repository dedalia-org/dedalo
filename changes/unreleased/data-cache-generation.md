---
title: "Presets and hierarchy lists no longer stay stale after a save made during their read."
type: fixed
audience: user
date: 2026-12-06
breaking: false
wc: WC-2026-12-06-data-cache-generation
---
A preset or hierarchy-type list read at the same moment as a save could keep showing the
state before the save until the next change. Such a read is now served but not kept, so the
next request sees the saved state.

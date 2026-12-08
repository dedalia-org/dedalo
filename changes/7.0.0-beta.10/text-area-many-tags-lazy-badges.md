---
title: Editing a text with thousands of tags no longer freezes the page for seconds.
type: fixed
audience: user
date: 2026-11-28
---
When a transcription or description field opened its editor, every tag badge (time codes, index marks…) was loaded at once, and each one forced the editor to recalculate its layout: with 3000 tags the page froze for about 11 seconds. Badges now load only as they scroll into view, also when the text is saved. The saved text is unchanged.

---
title: The media control panel no longer says that a web server reload applies a new access mode.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-12-17-media-control-served-copies
---
On a host set up by hand before 2026-10-12 (the single-unit set), the message after a mode change asked only for
`nginx -s reload`. The site serves root's copy of the media rules, so the reload read the previous rules again: after
turning the protection on, the media stayed public. The panel and the manual now ask for the refresh of that copy.
**If you changed the mode on such a host with a reload alone, refresh the copy**: see
[Changing the media access mode](./install/production.md#changing-the-media-access-mode).

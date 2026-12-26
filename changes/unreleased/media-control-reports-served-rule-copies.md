---
title: The media control panel no longer reports a mode change as applied while the web server still serves the old rules.
type: security
audience: admin
date: 2026-12-17
breaking: false
wc: WC-2026-12-17-media-control-served-copies
---
On an instance set up by the installer, the web server does not read Dédalo's own
media rules. Both nginx and Apache serve a root-owned copy of them. After you changed
the media access mode, the panel said the Apache change "applies immediately",
but Apache kept serving the previous mode until root refreshed the copy. If you
turned protection on, unpublished media stayed publicly readable in the meantime.

- The panel now shows a **served rules** row for Apache as well as nginx. When a copy
  is out of date, the row is marked as a danger and gives the one root command that
  refreshes it.
- After a mode change, the message says which web server still serves the previous
  mode and how to refresh it.
- A media mode that was hand-edited in the state file and is not valid is now shown
  exactly as stored, next to the mode that is actually in force (`publication`, the
  safe default).
- The marker counts say when they are not complete: *N or more* when the count stopped at
  its limit, *no readable* when the folder could not be read. Before, an unreadable folder showed 0.

On an instance installed by hand, the panel names the manual's own command to refresh the copy, because the installer's refresh command does not work there.

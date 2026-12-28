---
title: Replacing or restoring the session store now also removes the old sessions' media access.
type: security
audience: admin
date: 2026-12-17
breaking: false
---
When the session store (`dedalo_ts_sessions.sqlite`) was deleted to log everyone out, or restored from a backup, the sessions it no longer held were refused at once, but their media access stayed valid at the web server for up to twelve hours (or forever, with `SESSION_ABSOLUTE_TTL_SECONDS=0`).

Each media access marker now records which installation and which session store created it. The hourly sweep removes this installation's markers that no current session holds, whichever store created them. It never touches the markers of another installation that shares the media tree. Markers created before this change are removed only after the session time limit, as before.

The installation's identity is kept in a new file, `dedalo_ts_sessions.sqlite.instance`, next to the session store. Keep it when you restore this installation. Delete it in the copy when you clone an installation into a container or machine at the same path.

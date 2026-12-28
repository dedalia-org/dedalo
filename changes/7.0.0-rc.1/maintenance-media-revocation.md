---
title: Maintenance mode now also closes protected media files to everyone except root.
type: security
audience: admin
date: 2026-12-13
breaking: false
wc: WC-2026-12-13-maintenance-media-revocation
---
Maintenance mode refused every user except root inside Dédalo, but on an install with protected media the web server serves the files itself. Editors who were already logged in could keep opening protected images, audio, video and documents for the whole maintenance window. Switching maintenance on now removes their media access at once, and switching it off gives it back without a new login. A session that is logged out while one of its requests is still running also no longer gets a fresh media access back from that request.

---
title: The publication API v1 documentation page only sends its "Try it out" requests to the site serving it.
type: security
audience: admin
date: 2026-12-11
---
A link to the v1 documentation page could name another server in its address (`?host=…`), and every "Try it out" request — with the access code the visitor typed — was sent there. The page now always calls the server it is served from, whatever the link says, and the specification it loads no longer names a fixed host.

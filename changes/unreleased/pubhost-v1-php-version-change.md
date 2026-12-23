---
title: The runtime version of the Publication API v1 can be changed on Debian and Ubuntu while both versions run.
type: fixed
audience: admin
date: 2026-12-23
---
The pool of the new version used the same socket as the old one, so it refused to start and every
`provision apply` was undone. The socket name now ends in the version of the
runtime (`dedalo-<instance>-v1-<version>.sock`), and the old pool is retired only after the web server
has moved to the new one. The next `apply` renames the socket by itself; if your own configuration
names the old path, change it there.

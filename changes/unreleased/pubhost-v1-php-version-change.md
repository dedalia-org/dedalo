---
title: The PHP version of the Publication API v1 can be changed on Debian and Ubuntu while both versions run.
type: fixed
audience: admin
date: 2026-12-23
---
The pool of the new PHP version used the same socket as the old one, so its PHP-FPM refused to start
and every `provision apply` was undone. The socket name now carries the PHP version
(`/run/php/dedalo-<instance>-v1-php8.4.sock`), and the old pool is retired only after the web server
has moved to the new one. The next `apply` renames the socket by itself; if your own configuration
names the old path, change it there.

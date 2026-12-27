---
title: Publication host: the media include check now closes Apache's word splitting and interpreted values, and an nginx alias that would serve outside the media root.
type: security
audience: admin
date: 2026-12-11
---
The publication host agent checks every media include against a closed list before the web
server loads it. On Apache, a form feed, vertical tab or carriage return inside a line let a
proxy rewrite rule pass as a harmless one, and a `Header` value could read any file the web
server can read (`expr=%{file:…}`). Such lines are now refused: a directive line is plain
printable text, and `Header`, `<If>` and `RewriteCond` accept only the literal shapes Dédalo
writes. On nginx, an `alias` is now judged together with its `location`: a pairing that would
serve files beside the media folder (`location /m { alias <media root>/; }`) is refused. The
includes Dédalo renders are unchanged and keep passing.

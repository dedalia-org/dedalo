---
title: Publication host: a file with a very long name no longer stops `provision apply`.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
A file with a name near the system's 255-byte limit in the directory of web server contributions
made every `provision apply` on that host fail while removing it. It is now removed like any other
stray file.

---
title: A transcriber's host name can no longer reach a cloud metadata address through an IPv6 form.
type: security
audience: admin
date: 2026-12-24
breaking: false
---
With `DEDALO_TRANSCRIBER_ALLOW_PRIVATE_HOSTS=true`, a transcriber named by host was accepted when its name resolved to an IPv6 address that carries a cloud metadata address, although the same address written in the configuration was refused. Both are refused now. A transcriber on your own network works as before.

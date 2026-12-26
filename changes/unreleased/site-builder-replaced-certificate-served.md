---
title: The site builder reloads the web server after you replace a site’s certificate files.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
With `tls.mode: files`, a certificate replaced under the same name went on not being served, and `provision check` reported nothing. `check` now names it and `provision apply` reloads the web server.

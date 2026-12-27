---
title: The credential of an external service is sent over https on port 443 only.
type: security
audience: admin
date: 2026-12-23
breaking: false
---
With `DEDALO_EXTERNAL_ZENON_API_KEY` set, a service whose address is `http://` or names
another port is refused before any request is made, and shows as misconfigured. Change the
address, or remove the key. Installations without the key are not affected.

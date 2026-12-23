---
title: The Publication API v2 answers HEAD, and web pages can read its paging and cache headers.
type: fixed
audience: developer
date: 2026-12-23
wc: WC-2026-12-23-publication-api-v2-head-and-cors
---
`HEAD` works on every `GET` route. A script on another site can now read `Link`, `ETag` and the other headers the manual describes, and revalidate with `If-None-Match`. Clients behind a gateway that writes the port after the address are again limited one by one. The manual also corrects what `CORS_ORIGIN=*` means when keys are set: any site may send the key.

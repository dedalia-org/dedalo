---
title: An oversized request to the API is refused before the server reads it.
type: security
audience: admin
date: 2026-12-05
wc: WC-2026-12-05-api-json-body-cap
---
A request to the API used to be read and decoded whole, up to 256 MiB, before the server knew
who sent it — so one anonymous request could exhaust the server's memory. The body is now
capped before it is read: 64 KiB for a visitor without a session, 8 MiB for a logged-in user.
A larger request is refused with `request.body_too_large`. Media uploads are not affected.
Both caps are configuration keys: `SERVER_MAX_JSON_BODY_ANON_BYTES` and
`SERVER_MAX_JSON_BODY_AUTH_BYTES`.

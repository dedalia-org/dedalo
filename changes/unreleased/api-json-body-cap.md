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
A larger request is refused with `request.body_too_large`; a user whose session has expired
is asked to log in again instead, and their save is retried after login. A request whose body
takes longer than two minutes to arrive is refused with `request.body_timeout`. Media uploads
are not affected. The limits are configuration keys: `SERVER_MAX_JSON_BODY_ANON_BYTES`,
`SERVER_MAX_JSON_BODY_AUTH_BYTES` and `SERVER_JSON_BODY_READ_TIMEOUT_MS`. The time limit is kept
between 1 second and 1 hour.

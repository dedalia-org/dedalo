---
title: The nginx request-rate ceiling can no longer be skipped by sending a `Content-Range` header.
type: security
audience: admin
date: 2026-12-11
---
The API location counted a request against the per-address zone only when it carried no `Content-Range` header, so any client could send one and leave the 20-requests-a-second ceiling. Both zones are now keyed by the source address alone: the API location counts every request in the API zone, and the multipart-upload location every request in the upload zone. Apache sites have no request-rate ceiling, and the documentation no longer suggests `mod_ratelimit`, which limits bandwidth, not requests. Re-render an installed site with `--refresh-units`.

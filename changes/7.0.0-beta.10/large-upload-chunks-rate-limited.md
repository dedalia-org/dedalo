---
title: Large chunked uploads no longer stall at 100% behind the nginx rate limit.
type: fixed
audience: admin
date: 2026-12-01
---
The installer's nginx site allowed the API a burst of 40 requests, while the upload client sends up to 50 chunks at once (`DEDALO_UPLOAD_SERVICE_MAX_CONCURRENT`). On a fast link nginx refused chunks with 503, a large file could lose one for good, and the bar still read 100% / "Upload done." without ever joining the file. Upload chunks (the requests carrying `Content-Range`) now count against their own zone (`dedalo_<instance>_upload`, 100 r/s, burst 100); the rest of the API keeps 20 r/s, burst 40. The header is set by the client, so any request can claim the larger allowance: the per-address ceiling is effectively 100 r/s. The progress bar stops at 99% until every chunk is accepted, and a chunk that fails for good now shows the server's refusal instead of a generic error. Existing installations: re-run the installer to re-render the site file, or apply the same `map` + `limit_req_zone` + `limit_req` lines by hand (see `docs/install/manual_install.md`).

---
title: The shipped web server sites limit request bodies to what the engine accepts.
type: security
audience: admin
date: 2026-12-05
---
The nginx and Apache sites the installer writes, and the ones in `deploy/`, used to admit
300 MB on every request. They now allow 9 MiB, the logged-in API cap plus headroom. Only an
API multipart upload, which is one chunk of a media file, keeps its own larger limit of
288 MiB (`SERVER_MAX_BODY_BYTES` plus headroom). Both limits are derived from the engine's
configuration defaults; if you raise `SERVER_MAX_JSON_BODY_AUTH_BYTES` or
`SERVER_MAX_BODY_BYTES`, raise the site's limit to match.

On Apache, the old `LimitRequestBody` line bounded nothing on the API, because Apache does not
apply it to a proxied request. The site now refuses an oversized declared `Content-Length`
with mod_rewrite.

If you keep a hand-edited site, copy the split from `deploy/nginx.conf` or
`deploy/apache.conf`: on nginx, the server-scope `if ($http_content_type …)` rewrite and the
internal `/__dedalo_upload/` location; on Apache, the two `RewriteCond expr` rules.

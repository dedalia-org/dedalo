---
title: The web server now serves only media files — never upload staging, deleted versions or anything else under the media folder.
type: security
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-media-served-tree-allowlist
---
The media folder holds more than media: the upload staging area (files other users have not finished importing), the soft-deleted versions in `deleted/` folders, and the generated web-server rules. Logged-in users could read all of it, and anonymous visitors could read the deleted versions of a published record. Now only the media type folders (`image`, `av`, `pdf`, `svg`, `3d`) are served, and no `deleted` folder ever is, in every protection mode. On nginx, a rule an administrator adds for caching images or video (`location ~* \.(jpg|mp4)$`) can no longer bypass the access gate. Published files of sections that use an initial media path are now visible to anonymous visitors, as intended. `MEDIA_HTACCESS_ADDONS` lines must follow a fixed grammar (rewrite allow/deny lines, CORS headers); a set with one line outside it is ignored entirely and the server log names the line.

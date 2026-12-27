---
title: Publication host: an Apache media rule can no longer serve a folder beside the media folder.
type: security
audience: admin
date: 2026-12-11
---
The publication host's agent now refuses an Apache `Alias` whose web address ends in `/` but
whose folder does not. Apache adds the rest of the requested address to the folder name, so
`Alias /media/ "/var/www/media"` would have served `/media/_old/…` from the neighbouring folder
`/var/www/media_old/`. The rules Dédalo writes have never used this form, so existing hosts are
not affected. nginx's `alias` was already checked this way.

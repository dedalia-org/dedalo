---
title: The reference web server configurations now carry the installer's policy.
type: fixed
audience: admin
date: 2026-12-11
---
`deploy/apache.conf` is now generated from the installer's own Apache renderer, so it has root's media-rules copy, `AllowOverride None`, the page proxied to the engine and the name guard. The nginx reference files and the sample in [The web server site](./install/reverse_proxy.md#a-site-written-by-hand) repeat the security headers in every location that sets its own headers, and the TLS template refuses a symbolic link to a file another account owns (`disable_symlinks if_not_owner`). A site written by hand from the older files should be compared with the new ones.

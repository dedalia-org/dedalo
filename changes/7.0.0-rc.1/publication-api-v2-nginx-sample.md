---
title: Publication API v2: the nginx sample goes inside the site's own server block.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
`nginx/dedalo_api.conf` was a whole site with its own `server` block for `your-domain.com`, on port
80. Copied to `conf.d` as told, it did not answer on the site's own HTTPS address. It now holds only
the API's `location` blocks: copy it to `/etc/nginx/dedalo_api.conf` and `include` it in the server
block of your site ([deployment, mode B](./diffusion/publication_api/v2/deployment.md)). A copy you
already edited keeps working.

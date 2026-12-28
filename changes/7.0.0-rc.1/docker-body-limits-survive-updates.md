---
title: Docker: raised request-body limits, and other edits of the nginx site, survive an image update.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
The manual told you to raise the limits inside the generated nginx site, and the next image update wrote the default limits back without a word. Set `DEDALO_PROXY_BODY_LIMITS` in `.dedalo.env` and run `./deploy/dedalo-image-update.sh --site`: the site is rendered with those limits, now and at every update ([how](./install/docker.md#configuration)). An update no longer replaces a generated site that was edited; the first one after 7.0.0-beta.10 cannot tell, so it keeps the previous file as `nginx.docker.generated.conf.replaced`.

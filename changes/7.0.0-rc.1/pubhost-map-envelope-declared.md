---
title: On an nginx publication host, each site's media folder is the one its declaration names, not the one it sends.
type: security
audience: admin
date: 2026-12-23
breaking: true
wc: WC-2026-12-23-pubhost-map-envelope-declared
---
The sites of an nginx publication host share one media map, and the host accepted for each site the media folder that site's own agent first sent. Now it accepts only the folder the site's declaration names. Two new optional keys say it: `media.url_dir` (the work system's `DEDALO_MEDIA_DIR`, by default `media`) and `media.image_folder` (by default `image`). With the default folders there is nothing to add: update the agent's code of every instance, then run `provision apply` once for each. With another folder, `apply` stops before it writes anything and prints the key and the value to add. What the host already serves stays served meanwhile. If the work system later moves its media to another folder, a new step is needed on the host. See [Media folders on nginx](./install/publication_host_operations.md#media-folders-on-nginx).

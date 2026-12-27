---
title: Installations that rename a media folder or a master quality can install and refresh their web-server media rules again.
type: fixed
audience: admin
date: 2026-12-17
wc: WC-2026-12-11-media-served-tree-allowlist
---
When an installation set its own name for a media folder (for example `DEDALO_IMAGE_FOLDER`)
or, with published media, for a master quality, the root script that copies the media rules
into the web server refused every copy: the installation step stopped, and a later refresh
kept the old rules, so the newer protections never reached the web server. The script now
accepts these names when they are plain folder names, and still refuses anything else.

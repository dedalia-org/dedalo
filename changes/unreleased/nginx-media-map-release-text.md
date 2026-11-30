---
title: On nginx, the host-wide media map is now accepted only when it is exactly the map this release generates.
type: security
audience: admin
date: 2026-11-30
---
On nginx, one instance's media map is included for every Dédalo instance on the host, and its values set the session check and the SVG safety headers of all of them. `dedalo-media-rules.sh` used to check only the shape of each map line, so an instance's service account could change those values for its neighbours, for example to serve another instance's SVG files inline with no Content-Security-Policy. The script now copies the map only when it is byte for byte this release's map, apart from its `# config-hash:` line and the media URL prefix, and the installer compares the rules of two instances' maps rather than their hash comment. A generated map always passes. If your instance is on nginx, re-run the copy after updating: [refresh the media rules](./install/production.md).

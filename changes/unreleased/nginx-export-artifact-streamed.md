---
title: An exported HTML file downloads as it is produced on an nginx site, not after it is finished.
type: fixed
audience: admin
date: 2026-12-17
---
nginx sites stream the export download location unbuffered, so a long export starts arriving at once. An export saved as `.html` was taken by the site's HTML-page rule instead, which buffers, so its download waited for the whole file. The export location now wins over every pattern rule (`location ^~ /dedalo/export/artifact/`). The shipped nginx configurations and the reverse-proxy guide carry the same line; a hand-written site should change its export `location` the same way.

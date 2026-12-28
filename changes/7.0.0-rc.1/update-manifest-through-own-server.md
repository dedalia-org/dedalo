---
title: The update panels ask the update servers through your own server, not from the browser.
type: changed
audience: admin
date: 2026-12-22
wc: WC-2026-12-22-update-manifest-through-engine
---
Update code and Update ontology used to contact the update server directly from the superuser's browser, with the access code in the page. The server now makes that request, and the access code never leaves it. The computer you update from no longer needs to reach the update server, and an update server no longer needs `DEDALO_CORS_ALLOWED_ORIGINS` for clients of this release; keep it while you serve clients of 7.0.0-beta.10 or earlier. When an update server cannot be read, the panel names it and says why. The page's security policy no longer allows the browser to connect to the update servers.

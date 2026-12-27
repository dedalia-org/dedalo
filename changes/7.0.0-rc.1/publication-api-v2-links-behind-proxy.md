---
title: Behind the shipped Apache and nginx configurations, the publication API's "next page" links stay inside the API.
type: fixed
audience: developer
date: 2026-12-11
wc: WC-2026-12-11-publication-api-v2-public-self-links
---
The shipped proxy configurations remove the API's path prefix before forwarding a request, and the API built its pagination `Link` header (`rel="next"`, `rel="prev"`) and the `instance` of an error from the path it received — so every "next page" link pointed outside the API. Both now carry the public path (`BASE_PATH` followed by the route), whatever the proxy forwarded.

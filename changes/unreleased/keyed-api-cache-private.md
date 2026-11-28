---
title: Publication API v2 responses behind API keys are no longer cacheable by shared proxies.
type: security
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-keyed-api-cache-private
---
With `API_KEYS` set, the API used to answer `Cache-Control: public, max-age=60`. A CDN or a reverse-proxy cache in front of it could then hand a response fetched with a key to a client without one, for up to a minute. A keyed deployment now answers `private` and `Vary: Accept-Encoding, X-API-Key`, so only the client's own cache stores the response. An open API (no keys) is unchanged. If you relied on a shared cache in front of a keyed API, it no longer stores those responses.

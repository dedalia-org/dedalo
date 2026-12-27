---
title: Every server answer, refusals included, now carries the security headers and a safe caching rule; API refusals are readable from allowed origins.
type: security
audience: admin
date: 2026-12-20
breaking: false
wc: WC-2026-12-20-edge-one-exit
---
Each address the server answers used to build its response on its own, so some answers left without the protective headers the rest carry (no content-type sniffing, no framing by other sites, the referrer rule and the page's content security policy): the raw record view, the environment view, the counters page, the media upload and text-tag endpoints, and the map tile proxy. Some refusals (an expired session, a missing file) could also be stored by a shared cache.

Every answer now leaves through one exit that adds the protective headers where the answer did not set its own stricter ones, applies the address's caching rule, and marks every refusal as never to be stored by a shared cache (a missing map tile may still be remembered by the user's own browser for two minutes, as before). JSON API answers are never stored by a cache, whether or not the caller is signed in.

On an installation that lists other sites in `DEDALO_CORS_ALLOWED_ORIGINS`, those sites now also receive the early refusals of the API (a request that is too large or not valid JSON) in a form their pages can read, instead of an opaque network error.

The text-tag image address answers only at `/dedalo/core/component_text_area/tag/`, as the web server configurations already route it.

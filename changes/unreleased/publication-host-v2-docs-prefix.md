---
title: Publication host: the v2 API documentation pages work under the site's API path.
type: fixed
audience: admin
date: 2026-11-28
breaking: true
---
On a publication host, `…/server_api/v2/docs` opened, but its links to Swagger and Scalar
answered 404, and the Swagger page stayed blank: its styles, its scripts and the API
specification were requested from the root of the website. The web server passed requests to
v2 without the site's API path, and v2 did not know that path, so it built its links from its
own default. Now the generated web include passes the path on unchanged, and the v2 service
runs with `BASE_PATH` set to the same `site.api_paths.v2`. The documentation pages, their files
and the specification's server address all point where the site serves them.

**Existing hosts:** after updating the publication host's code, run
`provision apply <instance>` (or the guided install again) as root. It rewrites the web
include and the v2 service, reloads the web server and restarts v2. Your `v2.env` is not
changed; on a site, a `BASE_PATH` in it no longer has any effect. See the
[publication host guide](./install/publication_host.md).

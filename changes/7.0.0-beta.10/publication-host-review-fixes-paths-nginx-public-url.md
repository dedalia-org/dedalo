---
title: "Publication host: the API docs pages work behind an nginx site that serves its own static files, and pairing fills in the host's public address."
type: fixed
audience: admin
date: 2026-11-28
---
On nginx, the v2 API location now takes precedence over the site's own locations for static
files, such as a `location ~* \.(css|js)$` block. Before, such a block answered the
documentation pages' styles and scripts itself, and the Swagger page stayed blank.

The site's API path (`site.api_paths.v2`) can no longer contain an empty or `.` segment
(`/a//b`, `/a/./b`). The v2 service would refuse such a path at start-up.

A `v2.health_url` must now use a path that v2 serves on a site: `/health`, or the site's v2
API path followed by `/health`. A path under another prefix worked before and now fails every
release install, so it is refused with the two paths that work.

A host paired for the first time gets its public address from the panel draft it was built
from: `https://` followed by the draft's site domain. The Publication server API panel then shows
its documentation buttons without you entering the address. If a paired host still has no
public address, the panel says so instead of leaving out its buttons without a word.

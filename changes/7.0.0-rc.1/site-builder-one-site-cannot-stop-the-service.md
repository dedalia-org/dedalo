---
title: 'Site builder: one site can no longer stop the service or act on another site'
type: security
audience: admin
date: 2026-12-23
---
A build that moved its own log away, or printed without end, could stop the service for every site, and
a site whose `site.json` was rewritten to name another site could replace or delete that site's published
pages. Now such a build ends as failed, output is no longer kept whole in memory, and a `site.json` that names
another site, or is over 96 KB, is refused. A build that was interrupted is shown as failed instead of running
for ever. The list of files an agent changed is limited too: the chat shows `+` after the number when there were more.

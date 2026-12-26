---
title: A site over its disk quota is refused before it is published, and says so.
type: fixed
audience: admin
date: 2026-12-23
---
The size of a new build was not counted when it was compared with the site's quota, and a refusal could
be reported as a plain build error. The release is now measured with the rest, and the message names the
quota, or says that the size could not be measured.

A published release is also no longer readable by other accounts of the server: only the site builder and
the web server can open it. Releases made before are closed when the service starts.

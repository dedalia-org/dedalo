---
title: Two installer runs on one host no longer lose the nginx catch-all site.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
When another instance was removed while an install waited for it, the install finished without the site that answers unknown names, and such a request reached an instance. The step now looks at the file again before it writes, and `--resume` writes a missing one.

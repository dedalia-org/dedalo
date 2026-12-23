---
title: "Site builder: a replaced key or reviewer password takes effect on the next `provision apply`."
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
`check` and `apply` said that nothing was pending while the service kept the old key, and a password file with an older date was ignored. The first `apply` after this update restarts each site builder service once. A reviewer password longer than 72 bytes is now refused: no web server could check it, so the drafts answered 401. An empty password file is refused too: it made a login that asked for nothing. If a reviewer's file was ever empty, write a password in it and apply.

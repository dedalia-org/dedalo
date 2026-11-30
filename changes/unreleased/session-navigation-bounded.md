---
title: A list's remembered navigation can no longer grow without limit
type: security
audience: admin
date: 2026-11-30
---
The server remembers each list's filter and page for the session, and reads that memory on every
request. It had no size limit, so one user could store a very large value and slow the whole server
on each of their later requests. A session's navigation memory is now limited to 1 MB; a list
request over the limit still works, its navigation is just not remembered.

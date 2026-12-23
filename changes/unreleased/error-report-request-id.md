---
title: An error report now names the failed request in the server log.
type: fixed
audience: admin
date: 2026-12-23
---
An error report about a failed server call carried only a generic message and
`[object Object]`, so nobody could tell which line of the server log explained it.
The captured error now ends with the request's id, `[req <id>]`. Search the server
log for that id to find the real cause. When the same failure repeats, the latest
three ids are kept.

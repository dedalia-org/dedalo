---
title: nginx now streams request bodies to the engine instead of storing them first.
type: changed
audience: admin
date: 2026-12-11
---
The API and upload locations buffered each request body to disk before the engine saw the request, so an anonymous client could make nginx store up to the body limit (288 MB on an upload) before the engine refused it. With `proxy_request_buffering off` the engine refuses such a request on its headers. Re-render an installed site with `--refresh-units`.

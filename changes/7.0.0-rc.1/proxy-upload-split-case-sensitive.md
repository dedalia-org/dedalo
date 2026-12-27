---
title: A request can no longer claim the upload rate allowance by writing its Content-Type in capitals.
type: security
audience: admin
date: 2026-12-17
---
The site sends an API multipart upload to its own location, with a larger body limit and, on nginx, a request-rate allowance five times the API's. It recognised an upload whatever the case of its `Content-Type`, while the engine takes as an upload only a lowercase `multipart/form-data` and serves anything else as an ordinary API request. So a client writing `Multipart/Form-Data` had every API call rated as an upload.

The sites now use the engine's own rule, so only a request the engine handles as an upload gets the upload allowance. An installed site takes it with `--refresh-units`; a site written by hand changes `~*` to `~` in its `if ($http_content_type …)` line (nginx) or drops the final `i` of the `m#^multipart/form-data#i` match (Apache) ([Reverse proxy](./install/reverse_proxy.md)).

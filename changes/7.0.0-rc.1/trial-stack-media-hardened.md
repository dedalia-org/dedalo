---
title: The trial Docker stack never serves an uploaded SVG inline or an active document from the media tree.
type: security
audience: admin
date: 2026-12-17
---
The trial stack (`docker-compose.simple.yml`) serves media with no access control: anyone who can reach it can read every file. That is its stated trade. Its nginx configuration also left out the hardening the full stack keeps even with protection off: an uploaded SVG or XML file was served inline on the application's own origin, where a script inside it could run with the user's session, and HTML documents or scripts placed under the media tree were served too.

Both trial configurations (`deploy/nginx.simple.conf`, `deploy/nginx.simple-tls.conf.tpl`) now carry the full stack's protection-off media rules, generated from the same source: uploaded SVG and XML download in an isolated origin, the server-generated SVG envelopes display with script blocked, and active documents, scripts, working files and the marker store are never served. Restart the trial's nginx container to pick the new file up.

---
title: Map tiles have their own request limit in nginx
type: changed
audience: admin
date: 2026-12-26
---
A map of a large screen asks for a few hundred tiles at once, and nginx counted them in the same limit as the API (20 requests a second for each address). The tiles took the room of the page's own calls, and people behind one public address felt it first. Tiles now have a limit apart: 100 requests a second for each address, with a burst of 400. Every other limit stays as it was. The Apache sites have no request limit, so nothing changes there.

An existing site keeps its old file until it is written again: `--refresh-units` on a host made by the installer; the image update, or `deploy/dedalo-image-update.sh --site`, on a Docker host; on a site written by hand, copy the new `limit_req_zone` line and the `map_tile` location from `deploy/nginx.conf`.

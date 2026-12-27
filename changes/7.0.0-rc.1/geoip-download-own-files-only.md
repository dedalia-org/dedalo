---
title: A failed GeoIP download can no longer delete the country database another server just installed.
type: fixed
audience: admin
date: 2026-12-20
breaking: false
---
Servers that share one GeoIP folder (several instances, containers on one volume) each download the country database and publish it under one shared name. A download that failed while writing its checksum removed the shared database by name, which could be the good copy another server had just published, and it computed that checksum from the shared file rather than from the bytes it had downloaded. A download now computes the checksum from its own file before publishing anything, and on failure removes only the file it published itself. A download that stops early (size limit, stall) also closes the connection and leaves no timers running.

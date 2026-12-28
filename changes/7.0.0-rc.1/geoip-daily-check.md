---
title: The country database is refreshed while the server runs.
type: fixed
audience: admin
date: 2026-12-24
---
The server looked at its IP to Country database only when it started: a server that stays up never refreshed it, and a first download that failed was not tried again until the next restart. It now checks once a day, tries a failed download again, and replaces a copy that is more than 30 days old. `DEDALO_GEOIP_AUTO_UPDATE=false` still makes no download at all.

---
title: A downloaded file that is no country database no longer blocks GeoIP.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
When the configured address (`DEDALO_GEOIP_DB_URL`) answered something else, such as the CSV edition, the file
was installed as a fresh database: no country was resolved, and no new download was tried until the file was old.
The download is now checked first and refused, the working database stays, and a wrong file already installed
is set aside and downloaded again.

---
title: On a publication host, only root can read `v2.env`.
type: security
audience: admin
date: 2026-12-23
breaking: false
---
The file holds the database account of the Publication API v2. It was readable by the group of the v2 service, although systemd reads it as root and the service never opens it. `provision apply` now makes it `root:root`, mode `0600`, and never changes its contents; it also moves it to `/etc/dedalo_publication_host/<instance>/v2.env` (see the entry about the site's home). See [the API configuration files](./install/publication_host_manual.md#5-create-the-api-configuration-files).

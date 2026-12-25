---
title: An installation made by hand now knows its own public address.
type: fixed
audience: admin
date: 2026-12-25
---
The command of [Install by hand](./install/manual_install.md#manual-host_engine) did not give the installer the address of the site, so `DEDALO_HOST` and `DEDALO_PROTOCOL` were missing from `.env` and the server called itself `http://localhost`. A code or ontology server installed this way gave the others download links that did not work. The command now includes the address. If you installed by hand before, add the two lines to `../private/.env` and restart the server.

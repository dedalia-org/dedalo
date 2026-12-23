---
title: A `provision apply` that stops half-way is finished by the next one.
type: fixed
audience: admin
date: 2026-12-23
---
If `apply` stopped after writing its files, the next run found them right and skipped steps that were still needed: the reload of the web server or of the v1 API’s service, the restart of polkit after new fapolicyd rules, the update of the shared nginx media map. It now records these steps before it starts and does them on the next run; `check` lists them. If a later reload fails, `apply` puts back the configuration the server was really running. And a v1 API provisioned by a run that stopped is removed when you take v1 out of the declaration.

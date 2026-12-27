---
title: Site builder: changing a site's domain no longer takes the published site off the air
type: fixed
audience: admin
date: 2026-12-23
---
Editing `sites[].domain` (or `sites[].webspace`) and applying pointed the site at a new, empty directory
and left every published release in the old one, with "converged" as the result. The run now refuses, names
both directories and writes nothing until the old one has been moved.
See [Changing a site's domain](./administration/site_builder.md#changing-a-sites-domain).

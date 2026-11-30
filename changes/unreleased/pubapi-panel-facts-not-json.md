---
title: The Publication server API panel lists its settings in words instead of raw JSON
type: fixed
audience: admin
date: 2026-11-30
---
Maintenance › Publication server API printed its whole configuration as raw JSON under the
buttons, including the access code of every API v1 database. It now lists the diffusion domain,
the publication languages, the resolve levels, the API v1 databases by name and how many sections
the ontology publishes, one labelled line each; a setting that is not set reads *not set*
([publication API](./diffusion/publication_api/publication_api.md)).

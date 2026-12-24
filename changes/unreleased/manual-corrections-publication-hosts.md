---
title: The manual pages of the publication hosts, the Publication API v2 and the site builder are corrected.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
A hand-written declaration for Apache beside an installed work system needs `media.backend`
([the manual install](./install/publication_host_manual.md#2-declare-the-instance)). A site alias
answers plain `http` only ([site builder](./administration/site_builder.md)). In the API v2, thesaurus
tables have a `lang` column too, so a list without `lang` returns one row per language
([records and languages](./diffusion/publication_api/v2/records_and_languages.md)).

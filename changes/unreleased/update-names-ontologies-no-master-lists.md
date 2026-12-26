---
title: An update names the ontologies that no master updates.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
When the entries of `ONTOLOGY_SERVERS` share out the ontologies with `tlds`, an active ontology that none of them listed was left at its old version and nothing said so. The update run still goes on, and now names it in the server log and in `bun run update status`. See [Updating the ontology](./administration/updates/updating_ontology.md).

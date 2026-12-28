---
title: An ontology master no longer needs open cross-origin access.
type: fixed
audience: admin
date: 2026-12-24
---
The **Serve Ontology** panel and the manual asked every master to set `DEDALO_CORS_ALLOWED_ORIGINS=["*"]`. A client's server now asks for the ontology itself, so two keys are enough. The setting is needed only while you serve clients of 7.0.0-beta.10 or earlier: a master that serves none can remove it. See [Updating the ontology](./administration/updates/updating_ontology.md).

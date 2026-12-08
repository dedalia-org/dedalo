---
title: Publication API v2 relation resolution no longer hides a database time limit as a success.
type: fixed
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-publication-statement-timeout
---
A request that resolves relations (`resolve_relations`, `resolve_inverse_relations`), or an AV indexation fragment's thesaurus terms, used to answer as a success when one of those database statements hit its time limit. The relations stayed unresolved or the terms were left out, with no sign that anything had gone wrong. The request now answers `504`, and on MCP the tool call fails. Running past the query budget always answers `429`, and that now holds for the terms lookup too. Other resolution failures are still skipped, as before.

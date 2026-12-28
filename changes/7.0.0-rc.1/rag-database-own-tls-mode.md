---
title: The semantic search database can have its own TLS mode.
type: added
audience: admin
date: 2026-12-24
---
`DEDALO_RAG_DB_SSLMODE` sets the TLS mode of the connections to the vector database, for an installation whose vector database is on another host than the main one. Unset, it follows `DB_SSLMODE` as before.

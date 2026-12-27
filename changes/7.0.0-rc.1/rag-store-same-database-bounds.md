---
title: The semantic search database follows the same limits and encryption setting as the main one.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
The connection to the vector database ignored `DB_SSLMODE`, `DB_STATEMENT_TIMEOUT_MS` and the wait for a free connection, and its statements were not timed. A slow search could hold a request without end. All four now apply, and its slow statements appear in the log with the mark `[vector store]`. Building an index is exempt from the time limit, as other maintenance is.

---
title: A database query stopped for taking too long always says so
type: fixed
audience: user
date: 2026-12-28
---
When the server's clock was corrected while a query was reaching its time limit, the query was stopped but the user could read "An unexpected error occurred" instead of the message about the time limit. Dédalo now takes the reason from PostgreSQL itself. The limit (`DB_STATEMENT_TIMEOUT_MS`) does not change.

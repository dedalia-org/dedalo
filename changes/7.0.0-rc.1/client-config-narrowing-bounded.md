---
title: A request can no longer tie up the server by naming a huge list of sections in a field's configuration.
type: security
audience: admin
date: 2026-12-13
---
A signed-in user could send a field configuration whose section list held hundreds of thousands of made-up names. The server looked every one of them up before refusing the request, holding a database connection for minutes, writing a log line per name and pushing real entries out of the shared ontology cache. Such a list is now refused before any lookup, and the configuration a request may carry has a size limit.

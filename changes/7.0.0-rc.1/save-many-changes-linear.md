---
title: Saving many changes to one field in a single request no longer holds up the whole server.
type: fixed
audience: user
date: 2026-12-24
breaking: false
---
A save that replaced or removed many items at once went back over every item already released for each new change, so a request with thousands of changes could keep the server busy for minutes while everyone else waited. Each released item is now noted once. What is stored is the same.

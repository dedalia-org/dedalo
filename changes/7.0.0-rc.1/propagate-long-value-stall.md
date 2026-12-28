---
title: Propagating a very long list of values no longer stops the server.
type: fixed
audience: admin
date: 2026-12-24
---
**Add** and **Delete** compared every value sent with every value stored, so one request
with thousands of values could keep the server from answering anyone for minutes. The
comparison now takes time in proportion to the list, and the length of the list counts
against the request's work budget (`SERVER_REQUEST_WORK_UNITS`).

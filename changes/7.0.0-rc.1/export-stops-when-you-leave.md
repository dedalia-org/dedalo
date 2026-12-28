---
title: An export that is abandoned stops at once.
type: fixed
audience: admin
date: 2026-12-23
---
When the browser closed the connection in the middle of a large record, the server went on reading it although the export no longer counted towards the limit of simultaneous exports. It now stops, and only then frees its place.

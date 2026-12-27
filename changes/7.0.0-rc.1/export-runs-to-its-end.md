---
title: Exports stop when asked and end when they should
type: fixed
audience: user
date: 2026-12-23
---

Stopping an export takes effect inside a very long record, and a streamed export is no longer cut by the time limit of a normal request. One failed status request no longer paints a finished export as failed. If one user's export folder cannot be read, the expired exports of the others are still removed.

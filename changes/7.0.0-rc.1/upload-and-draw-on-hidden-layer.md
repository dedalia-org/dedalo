---
title: The same file can be chosen again after a failed upload, and a drawing on a hidden layer is saved visible.
type: fixed
audience: user
date: 2026-12-24
breaking: false
---
- After an upload was refused or failed, choosing the same file again did nothing until the panel was closed.
- In the image drawing tools, a click on a draw mark shows its layer even if the layer is hidden. What was drawn there was saved hidden. Drawing on it now makes the layer visible; only looking at it changes nothing.

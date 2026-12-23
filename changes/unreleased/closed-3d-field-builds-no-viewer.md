---
title: A 3D field closed before it is shown no longer leaves its viewer running.
type: fixed
audience: user
date: 2026-12-22
breaking: false
---
The 3D viewer starts when the field comes into view. If the record or tool was closed or refreshed just before that, the viewer started anyway and kept running in the background until the page was reloaded.

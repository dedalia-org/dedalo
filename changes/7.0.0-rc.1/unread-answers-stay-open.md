---
title: A slow page no longer leaves requests open for as long as it is shown.
type: fixed
audience: user
date: 2026-12-22
breaking: false
---
When an answer took long, the page asked the server whether it was alive and never read the reply, so the browser kept that request open. The same happened while following a code update when a map tile was checked, and when a 3D model file, an interface text file or an audio file for transcription was missing. The login screen now counts a file as loaded once it has fully arrived, and rotating an image waits for the new file before showing it.

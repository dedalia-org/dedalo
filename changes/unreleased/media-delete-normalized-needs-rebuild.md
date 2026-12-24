---
title: "Delete normalized files" no longer removes files that the tool cannot rebuild.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-media-replaced-original
---
With this option, **Update cache** and **Media versions** removed the web version of audiovisual files and did
not build a new one, without reporting it. Files are now cleared only when the same run can rebuild them, and
they are put back when the rebuild fails; in any other case they are kept and the tool says why. The option is
no longer offered for audiovisual components. The same holds for each alternative format and PDF cover: one that this
server cannot write again is put back, and the report says so.

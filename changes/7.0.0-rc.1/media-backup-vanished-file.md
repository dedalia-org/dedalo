---
title: A file removed during the nightly copy no longer costs the media backup.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
One upload finished or one temporary file renamed during the copy made the whole night's generation fail. The copy now takes a second pass and is kept. A media volume that is unmounted during the copy is still refused. The site-builder backup does the same, and goes on with the other sites when one of them fails.

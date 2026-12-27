---
title: On an nginx publication host, `provision apply` cleans the shared media map of sites that are gone and of stray files.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
Now `apply` clears the media folder recorded for an instance that is no longer declared on the host. A sibling instance that fills the shared directory with files can no longer make `apply` empty this instance's own part of the map.

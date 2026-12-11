---
title: Publication host: provision apply clears stray files from the shared nginx map store, and names the right instance to update.
type: fixed
audience: admin
date: 2026-12-11
---
`provision apply` now also removes files in the shared nginx map's contribution folder
whose names are not `<instance>.json`. The map service never reads them, so they only took
up space. When the map service holds back one instance's map because it is newer than the
service understands, `provision check` now names that instance and says that its previous map
entry is still served.

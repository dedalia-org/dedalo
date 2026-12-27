---
title: The new setting DEDALO_PDF_OCR_WORKERS lets a server with free processor cores read several pages of a scanned PDF at once.
type: added
audience: admin
date: 2026-12-23
---
The default is 1 (page by page). Raise it only on a machine with cores to spare: several OCR can run at the same time, and each uses this many workers.

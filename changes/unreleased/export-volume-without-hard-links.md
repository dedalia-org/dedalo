---
title: Exports work on a volume without hard links.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
With `DEDALO_EXPORT_ARTIFACTS_DIR` on such a volume (SMB, exFAT, some FUSE mounts) every export failed and could not be deleted. Those exports can be deleted now.

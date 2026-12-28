---
title: Saving an image annotation can no longer freeze the server.
type: security
audience: admin
date: 2026-12-16
wc: WC-2026-12-11-media-served-tree-allowlist
---
An editor saving a crafted image annotation (many namespace declarations over many
elements) could hold the server for minutes, stalling every user. The annotation check
now costs time in proportion to the drawing's size, and an annotation nested more than
64 levels deep, or declaring more than 64 namespaces on one element, is refused. Drawings
made in the annotation editor are not affected.

---
title: Changing `v2.unit` on a publication host no longer leaves two API v2 services.
type: fixed
audience: admin
date: 2026-12-23
---
`provision apply` created the service with the new name and left the old one running on the same socket. It now stops before changing anything and prints the commands that remove the old service. Run them, then `apply` again. See [several instances on one server](./install/publication_host_manual.md#several-instances-on-one-server).

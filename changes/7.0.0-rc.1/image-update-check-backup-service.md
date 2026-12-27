---
title: The dry run of a Docker update says when the backup service is stopped.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
`dedalo-image-update.sh --check` accepted an update that the real run then refused. Both now make the same check.

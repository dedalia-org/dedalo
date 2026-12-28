---
title: A Docker update brings the installer's Let's Encrypt override up to date.
type: changed
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-10-09-update-code-image-channel
---
On a Docker install with Let's Encrypt, the installer writes `compose.override.yaml`. A later release could need another text there, and the update stopped and asked you to edit the file by hand. The update now rewrites it when it is exactly what an earlier installer wrote, and starts the certificate renewal and nginx as the new text says. A file you edited is left alone, and the update names it. See [the images the stack runs](./install/docker.md).

---
title: The resume command the installer prints now works after an install from a downloaded release.
type: fixed
audience: admin
date: 2026-12-25
---
After `install.sh --release …`, the lines to resume or undo an install did not name the release, and the downloaded `install.sh` stopped: it had no Dédalo beside it. They now carry `--release "$URL"` and the release's sha256: set `URL` to the archive you started with. See [Resuming and undoing an install](./install/troubleshooting.md#resuming-and-undoing-an-install).

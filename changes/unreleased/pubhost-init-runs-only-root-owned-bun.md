---
title: The publication host's guided install never runs a Bun that is not root's alone.
type: security
audience: admin
date: 2026-11-30
---
`provision init` runs as root, and asking a Bun for its version runs it. In the home layout, the step that installs Bun asked the file already at `bun_bin` for its version first, before any ownership check: a site account that owned the home before the install could leave its own program at `<home>/.dedalo_bun/bin/bun`, the name init itself proposes, and root ran it. Now root runs a Bun only when the file and every directory above it are root-owned, not writable by group or others, and no symbolic link; the command door refuses to start anything else, whoever calls it. In the home layout a directory below the home that another account owns stops the install with the fix, where it was ignored before, and a previous `bun_bin` that was not root's own is never written back as root's after a failed check. See [`bun.install`](./install/publication_host_troubleshooting.md#init-bun-install).

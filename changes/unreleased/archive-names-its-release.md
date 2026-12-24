---
title: A section archive says which release wrote it.
type: added
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-12-24-archive-engine-release
---
The archive's `manifest.json` recorded only the data version (`7.0.0`), the same for every beta. It now also records the release, such as `7.0.0-beta.10`, in `engine_release`, and `bun scripts/archive.ts verify` prints it. Archives made before this version are read as before, and an older Dédalo reads the new ones.

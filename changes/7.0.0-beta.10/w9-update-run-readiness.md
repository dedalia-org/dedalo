---
title: The Update code panel no longer says "ready" while an update run blocks a new one.
type: fixed
audience: admin
date: 2026-11-30
breaking: false
wc: WC-2026-11-30-update-code-run-readiness
---
While an update run was still in flight, a run journal could not be read, or a run that ended needing a database restore was still open, the panel showed every readiness line green and the Update button was only refused after you pressed it. A new line, *No update run in flight or awaiting a database restore*, now shows the block before you press anything; close an open restore with `bun run update abort <note>`. See [Updates](./administration/updates/index.md).

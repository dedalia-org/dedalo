---
title: After a data restore, media is no longer copied to publication hosts when the media index could not be rebuilt.
type: fixed
audience: admin
date: 2026-12-20
breaking: false
wc: WC-2026-12-20-post-restore-dependency-deferred
---
After a data restore, Dédalo rebuilds the published-media index and then copies it to every copy-mode publication host. The copy ran even when the index rebuild had failed or was postponed, so hosts could receive the pre-restore state. The copy now waits for a completed rebuild: when the rebuild did not complete, the copy only reports what it would do, and the restore report lists it as deferred and still to decide.

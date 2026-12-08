---
title: With semantic search on, a missing index queue no longer makes every save fail.
type: fixed
audience: admin
date: 2026-11-30
---
Each save marks the record for the semantic index. That step is meant to be best-effort, but when
its queue table was missing, the failed statement aborted the whole save, and every save and
delete then failed. The marker, and the matching marker for new media, now run in their own
savepoint. If they fail, only the marker is lost and the save completes.

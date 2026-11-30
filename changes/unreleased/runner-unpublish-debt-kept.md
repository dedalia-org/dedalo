---
title: An unpublish the publication run could not finish is no longer dropped
type: fixed
audience: admin
date: 2026-11-30
---
When a publication run removed a record from the public site but could not withdraw its media, it recorded the unfinished work for the retry queue. If the record itself was still marked for publication (the run had removed it because its whole table is set not to publish, or because its publication check failed), the retry queue took that mark as "publish it again" and dropped the work, so the record's media stayed publicly served. The retry queue now always finishes the withdrawal of a record the run removed.

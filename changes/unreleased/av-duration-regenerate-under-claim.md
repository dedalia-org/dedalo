---
title: "Update cache: an audiovisual duration is measured and written only while no upload or build is working on that file."
type: fixed
audience: admin
date: 2026-11-27
breaking: false
wc: WC-2026-11-22-media-icons-tc
---
When Update cache re-measures the duration of an audiovisual file, it now holds the file the
same way uploads and builds do. If an upload, a build or another operation is working on that
audiovisual field at the moment, the duration is not written and the run reports it as an
error line for that record; run Update cache again later to pick it up. The duration written
is always the measurement of the file present at that moment. A stored duration is still
replaced by the measured one; the previous value stays in the record's history.

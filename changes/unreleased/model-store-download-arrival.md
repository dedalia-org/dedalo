---
title: A model file being downloaded is no longer discarded by a request that arrives before the download ends.
type: fixed
audience: admin
date: 2026-11-30
---
A model file was written under its final name while it downloaded. A transcription started in
the meantime found an incomplete file, judged it corrupt and moved it to quarantine, destroying the
download in progress; the same happened to a store being copied in with rsync. Now a download is
written under a temporary name and takes its real name only once complete and verified, and a
file shorter than expected is reported as not yet there rather than quarantined. Several
simultaneous requests for a large model file also check it once instead of once each.

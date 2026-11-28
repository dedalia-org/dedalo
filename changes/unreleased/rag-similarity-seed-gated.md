---
title: Similarity searches no longer reveal records outside the caller's access.
type: security
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-rag-seed-acl-gated
---
"Records like this one", "similar objects" and object characterization start from a record the
caller names. Until now only the results were checked against the caller's permissions, not that
starting record: a user could name a record outside their projects, or one whose indexed field
their profile hides, and the neighbours that came back confirmed it existed and hinted at what it
contains. The starting record is now checked exactly like a result. A record the caller cannot
read gives the same empty answer as a record that was never indexed. Users who can read the
record see no difference.

---
title: Rolling back a publication API no longer reports a failure while the host is still working.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-publication-host-rollback-running
---
A rollback can take several minutes, and Dédalo stopped waiting after two. Trying again then undid a rollback that had
worked. The Publication hosts panel now says the rollback is still running and shows its result, and a repeated rollback
changes nothing when another release is already serving. Update the agent of each publication host to get this second check.

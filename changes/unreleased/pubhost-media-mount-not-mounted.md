---
title: The publication hosts panel no longer shows Media mount as OK when the shared export is not mounted
type: fixed
audience: admin
date: 2026-11-30
breaking: true
wc: WC-2026-11-30-publication-host-markers-expected
---
A publication host with shared media that found no publication markers read **Media mount**
*OK* `nothing_published_yet`. A shared export that is not mounted looks exactly like that from
the publication host, because the empty directory it is mounted on stays there, and so does a
wrong media directory. The panel said OK while every published file answered 404.

The work system now compares with its own store. **Media mount** is *BLOCKED* when the work
system has published records, or already has its `.publication` directory, and the host sees
none of it. The detail gives the number of records the host should see and whether anything is
mounted at the media directory (`no_markers_of_12:root_not_a_mount`). *OK*
`nothing_published_yet` is shown only when the work system has published nothing and the host
sees nothing ([troubleshooting](./install/publication_host_troubleshooting.md)).

The agent on the publication host reports two more facts for this, so its code must be
updated with the work system's: run the guided install again on the publication host from the
new kit. Until then its row shows the agent's answer as unreadable.

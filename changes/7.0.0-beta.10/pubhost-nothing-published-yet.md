---
title: A publication host nothing was published to yet no longer shows Media mount as blocked
type: fixed
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-publication-host-nothing-published
---
A freshly installed publication host showed **Media mount** *BLOCKED* `pub_unreadable` and the
advice to run init again, while init reported that the agent could read the media directory.
The directory the row looks for, `.publication/pub`, is created by the work system with the
first published record, so on a new host it is not there yet. The row now reads *OK*
`nothing_published_yet`, and shows the number of published records from the first one on.
*BLOCKED* `pub_unreadable` is kept for a directory that exists and the agent cannot list, which
is what init's
[`account.media_access`](./install/publication_host_troubleshooting.md#init-account-media-access)
names and fixes. The publication host's agent must be updated for the row to change (run its
guided install again from the new source).

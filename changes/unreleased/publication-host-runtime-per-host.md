---
title: Each publication host keeps its own runtime record, so one host's undeletable files no longer block the others.
type: fixed
audience: admin
date: 2026-12-18
wc: WC-2026-10-03-publication-hosts-widget
---
The engine records what it observes about each publication host: its API releases, its media
copy and the files still waiting to be deleted there, and its public-URL check. All hosts used
to share one file, `<private>/publication_hosts_runtime.json`. When one host's agent could not
delete its files (a read-only mount, wrong permissions), the files waiting for deletion
accumulated until that shared file was full, and every host's records were refused.

Each host now has its own file in `<private>/publication_hosts_runtime/<host>.json`, with its
own size limit. A host whose waiting deletions reach its limit stops recording new deletions:
those wait for a later round, and the host's media copy shows `pending`. That host still
receives newly published media, and no other host is affected. After fixing the host, the
next round deletes what was waiting.

The old shared file is no longer read. You can delete it: the next reconcile rebuilds every
host's record from what the hosts hold.

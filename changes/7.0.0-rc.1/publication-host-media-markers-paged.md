---
title: Copying media to a publication host keeps working on archives with about a million published records.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-publication-agent-media-markers-paged
---
Dédalo read the list of published records a copy-mode publication host holds as one block on the
first page of the host's media list. On an archive of roughly 0.8 to 1 million published records
with public media that block passed the 16 MiB a single answer may carry, and from then on every
copy round, every check of a removal and every withdrawal of a record unpublished elsewhere failed
for that host. Dédalo now reads that list page by page, 5 000 records at a time, within the same
limits as the media list (`DEDALO_PUBLICATION_MEDIA_MANIFEST_MAX_ENTRIES` and `…_MAX_CHARS`).
Update the publication host's agent together with Dédalo: an agent too old to page the list
answers that the route does not exist.

---
title: The time machine, activity and publication logs no longer stop at about 2.1 billion entries.
type: changed
audience: admin
date: 2026-12-13
wc: WC-2026-12-13-log-ids-bigint
---
The row numbers of the time machine, the activity log and the publication log were limited to
about 2.1 billion; past that every save that records history would be refused. They now go far
beyond any real use. On an existing installation the change runs after the update, in the
background while the server serves: each log is copied to the wider numbering in small batches,
then switched over in a moment. On a large installation this takes a while — about 35 to 50
minutes for a 50-million-entry time machine — and needs free disk space of at least the size of
the time machine table and its indexes. A restart in the middle continues where it stopped. The
same update builds, also in the background, an index that makes "who points at this record" lists
on heavily referenced records (a thesaurus term, a person, a place) much faster. See
[the first boot after migrating from v6](./install/migrating_from_v6.md).

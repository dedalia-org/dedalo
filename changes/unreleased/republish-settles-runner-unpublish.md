---
title: A republished record is no longer removed by an older pending unpublish
type: fixed
audience: admin
date: 2026-11-30
---
When a publication run withdrew a record (for example because the element's own rules excluded it) and could not finish the removal, it left a pending removal for the retry queue. If the record was then published again by the same element, that pending removal stayed open, and the next retry removed the freshly published record from the public site. A publication run now closes the pending removals that publication runs left for the records it publishes, for its element, in the same step as the write; a retry that waited for the run sees the closed entry and removes nothing. A removal owed because someone deleted the record is never closed by a run, even when the delete lands while the run is writing that record: the record is still removed from the public site.

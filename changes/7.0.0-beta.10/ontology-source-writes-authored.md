---
title: Repairing ontology TLDs and reordering ontology terms are now recorded, locked and limited to developers.
type: fixed
audience: developer
date: 2026-12-06
wc: WC-2026-12-06-ontology-source-writes-authored
---
*Repair TLDs* in the ontology parser rewrote the TLD of misfiled ontology records with one
database statement. It left no history, named no author, and was not ordered against other
saves. Each record is now saved separately through the normal save, with a history row that
names the developer. A record changed in the meantime is checked again first.

Reordering ontology terms in the tree also changed the ontology table directly, for any user
allowed to reorder, and outside the reorder's transaction. A rebuild running at the same time
could put the old order back. The ontology table now follows a reorder only for a developer,
inside the same transaction and ordered against rebuilds. Another user's reorder is reported
as out of sync by the ontology tools.

---
title: The move_tld, move_locator and move_to_portal transforms move everything that names a record, its media files included.
type: fixed
audience: admin
date: 2026-12-23
wc: WC-2026-12-23-address-moves-carry-everything
---
These transforms change the address of stored data, and each one left something behind: the media files
kept their old names and disappeared from the moved records, the deleted records of a moved section could
no longer be recovered, and the marks inside texts, the profile permissions and the lists of records a
user is limited to could go on naming the old address. All of it now moves with the records. The dry run
lists every media file it would rename, and renames that a stopped server left are finished at its next
start. See [what the address moves carry](./core/areas/area_maintenance.md#what-the-address-moves-carry).

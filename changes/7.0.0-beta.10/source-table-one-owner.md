---
title: Two sections can no longer publish into one database table
type: fixed
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-source-table-one-owner
---
A published table holds one section's records, keyed by record number and language only.
When two sections were configured to publish into the same table name in one publication
database, each overwrote the other's records. Deleting a record of one removed the
other's record with the same number from the public site. Rebuilding the media index
swapped which section's media was public.

A publication element with this configuration is now refused when it is checked or run,
and the message names both sections and their table nodes; give each section its own
table. On a configuration that still has such a table, deleting a record leaves that table
untouched and reports why, the media-index rebuild leaves its markers as they are and
reports the table, and the public-tier check lists it instead of comparing it.

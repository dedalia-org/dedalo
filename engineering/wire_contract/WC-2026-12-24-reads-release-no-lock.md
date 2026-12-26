# WC-2026-12-24-reads-release-no-lock — a read never frees the edit locks of its reader (RDA-879)

**Adopted:** 2026-12-24 (owner ruling E-3) · **Area:** `dd_core_api` `read`, field locking

## Shape before (PHP, TS)

A `read` whose `source.action` is `search`, or absent, freed every edit lock its reader held: opening a list
was taken for the end of the editing. The inspector's history lists, a picker's search and a list open in a
second tab are such reads, so the holder lost the lock of the field being edited, another user could take it,
and the last of the two saves won.

## Shape after (TS)

No read touches a lock. A lock ends when its holder leaves the field or the page, when it is not renewed for
150 seconds (a closed browser), or when an administrator frees it in Maintenance. The answer of `read` is
unchanged.

## Gates

`tm_bulk_label_read_native`: a list `search`, a read with no action, a Time Machine list and an unrouted action
all leave the lock held.

**Fixture interaction (DEC-14b):** none.

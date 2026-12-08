---
title: Media and CSV imports can no longer exhaust a section's record numbers or stall the server on an unusual file name.
type: fixed
audience: user
date: 2026-12-06
wc: WC-2026-12-06-import-files-matcher-and-ids
---
Matching uploaded media by file name read every record of the target section whenever the name
held an accent, a parenthesis or a leading underscore, which could stall the server for everyone.
The match now looks only at records whose file name can match, and refuses (rather than guesses)
when more than the configured search limit could. The standalone file-name lookup only reports
records you can see.

A record number taken from a file — a CSV `section_id`, a Zotero call number, or the leading
digits of a file name in "enumerate" mode — may no longer jump the section's record counter by
more than 10 000: such a row or file is refused with a message, because the jump could never be
undone and a jump to the maximum stopped every new record in the section. A global administrator
who really means such a jump (a migrated catalogue numbered far above the section's records) can
confirm it with the import option `confirm_large_raise`. A file name starting
with `0` (for example `0-photo.jpg`) no longer creates an unreachable record 0.

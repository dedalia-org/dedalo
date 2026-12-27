---
title: The media import reads the names of .mp4 and .mp3 files.
type: fixed
audience: user
date: 2026-12-24
wc: WC-2026-12-24-import-filename-extension
---
In *Import files*, the filename rules ignored any file whose extension has a digit or five
letters (`.mp4`, `.mp3`, `.pages`): with *Prefix indicates id*, `73.mp4` created a new record
instead of going to record 73, *Same name same record* gave each file its own record, and the
`-A`/`-B` suffix was not applied. These files now follow the same rules as the others. Recordings
imported before with those options are in the records the import created: check them, and revert
the run if needed. The manual now also says that a value typed in the Values form replaces that
field on every record of the import.

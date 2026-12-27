---
title: Media import: matching a file name never reveals a record you cannot see, and a refused file leaves nothing behind
type: security
audience: user
date: 2026-12-13
wc: WC-2026-12-13-import-files-matchers-scoped
---
The media import's two matching modes (by the source record's links, and by free file name) now compare a file name only against records you are allowed to read. Before, a name that matched a record of another project answered that record's number — in the per-file error of an import, or in the link-driven match — so guessing file names could reveal which records existed elsewhere and what their stored file names were. A record outside your scope now reads exactly like no record: "no target record matched". The refusal "more than N records may hold this file name" now counts only records you may read, so it says nothing about records elsewhere either. An administrator still matches every record.

A matched file is also checked completely before anything is written: every target record, its media field and every field the import form fills — including the values themselves, which are tried against the same rules a save applies and then discarded. If any of them is refused, the file is reported as failed and nothing of it lands — before, the image could already sit on the first matched record, and importing the file again put it there twice. One consequence: in a "resource section" import that matches by file name, a file-name field configured on the calling section needs the tool to be opened from a record; opened from the list, such a file is now refused before anything is imported.

An import whose tool configuration declares more fields than one request may carry (the server's request array limit) is refused before anything is imported.

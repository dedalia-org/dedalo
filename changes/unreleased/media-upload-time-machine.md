---
title: Media uploads now appear in the Time Machine, and a batch import's revert removes the records it created with their media.
type: changed
audience: user
date: 2026-12-06
wc: WC-2026-12-06-import-files-bulk-run
---
Uploading an image, audio, video or document file into a record was not recorded in that
component's Time Machine history. Every upload now adds a history entry with its author, so the
record's history shows when each file was uploaded and by whom. An upload also updates the
record's "Modified by" and "Modified date", so lists and searches by modification see it, and
components that observe the media field are recalculated.

Restoring an earlier upload's entry restores the record's description of that upload (file name and
file information), not the file itself. The replaced file is kept in the media `deleted` folder; use
the media versions tool to check the files against the disk.

When an upload is part of a batch import (Import files, an acquisition import, a Zotero import), its
entry belongs to the batch's process. Reverting that process now also removes the records the
batch created together with their uploaded media. Before, those records were kept and reported as
changed by someone else.

Known limitation: for a translatable media field, restoring an entry currently returns every
language's files as of that entry, so a file uploaded later in another language is removed from
the record (the file itself stays on disk). A fix is planned.

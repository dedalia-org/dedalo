---
title: A restore stopped while copying media no longer leaves a broken file that blocks running it again.
type: fixed
audience: admin
date: 2026-12-16
---
An archive restore copies the media files after writing the records. A copy that stopped part-way
— a full disk, or the command ended — left a truncated file in place, which was shown and published
as the record's image or video, and running the same restore again refused it as a file with
different content. Each media file is now put in place only once it is copied whole, so running
the same restore again completes it. See [Exporting data](./using/exporting_data.md).

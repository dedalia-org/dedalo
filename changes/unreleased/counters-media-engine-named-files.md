---
title: The post-restore counter repair reads only files the engine named, and no longer applies an implausible section number.
type: security
audience: admin
date: 2026-11-30
breaking: false
---
The "raise counters to the media" repair, which runs automatically after a data restore, used to read
every file anywhere under the media folder. That included upload staging and the rich-text image
folder, whose file names come from users. One crafted image name could push a section's record
counter to the highest possible number, after which no new record could be created in that section.

Now the repair reads only the media type folders the engine writes, skipping the rich-text image
folder and every `deleted/` folder. It accepts only exact engine file names. A file that names a
record more than one million above the database's own highest number is listed as **suspect** and
never applied. Each finding names the file by its path inside the media folder.

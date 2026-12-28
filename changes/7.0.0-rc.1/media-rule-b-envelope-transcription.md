---
title: Published media no longer exposes a record's image annotations or audio transcription copy through a folder named like a public quality.
type: security
audience: user
date: 2026-12-16
wc: WC-2026-12-11-media-served-tree-allowlist
---
When a section stores its media in sub-folders named by a field of the record, and a record
was published, a sub-folder named like a public quality (for example `1.5MB`) under the
image annotation folder or the audio transcription folder could be read by anyone. Those two
folders are now treated like every other private quality.

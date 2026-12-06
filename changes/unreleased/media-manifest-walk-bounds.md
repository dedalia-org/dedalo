---
title: The list of media files a publication host sends is now read within limits, set with DEDALO_PUBLICATION_MEDIA_MANIFEST_MAX_ENTRIES and DEDALO_PUBLICATION_MEDIA_MANIFEST_MAX_CHARS.
type: security
audience: admin
date: 2026-12-06
wc: WC-2026-12-06-media-manifest-walk-bounds
---
When media are copied to a publication host, Dédalo reads the host's list of files page by page.
A damaged or compromised publication machine could keep sending pages forever and fill the memory
of the work server. The list is now limited (two million files and 512 Mi characters of names by
default); past a limit the copy stops with an error naming the host. The publication panel's
check of one file now stops reading as soon as it finds it.

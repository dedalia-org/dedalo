---
title: Rotating or cropping a retouched master keeps the previous file, and audio/video fragment downloads are bounded.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-media-rotate-fragment-bounds
---
Rotating or cropping an image used to overwrite the retouched master with no copy kept. The previous file is now moved to the tier's `deleted/` folder first, and the change is recorded as a new version in the Activity log. The *Download fragment* button no longer cuts from master files, and a cut ends at the end of the recording. Downloaded fragments are kept as a cache of the 64 most recent per folder, so repeated downloads no longer fill the disk.

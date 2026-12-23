---
title: Uploading a .tif or .png over a .jpg original no longer loses the .jpg.
type: fixed
audience: user
date: 2026-12-22
---
When an image original (or retouched original) in the default format was replaced by a file in another format, the previous file was overwritten and no copy was kept. The betas from 7.0.0-beta.7 have this defect. The replaced file now goes to the `deleted/` folder of its quality, as any replaced file does, whatever the formats and even when the new file's versions cannot be built. An original already lost this way can only be recovered from a backup.

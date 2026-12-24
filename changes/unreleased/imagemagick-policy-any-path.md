---
title: The ImageMagick safety policy applies in a folder with a space or an accent.
type: security
audience: admin
date: 2026-12-24
breaking: false
---
When Dédalo was installed under such a path, ImageMagick did not find Dédalo's safety policy and ran with the one of the operating system, and images in CMYK could not be converted. Nothing to do after the update.

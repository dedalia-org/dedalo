---
title: Downloading or repairing an AI model reports a missing file instead of success.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
When one of the small configuration files of a transcription model could not be downloaded, the download and the repair answered that everything was right and browser transcription then failed. A file that the catalogue lists as part of the model now counts as missing. A file that cannot be read for a moment is no longer moved to quarantine as damaged.

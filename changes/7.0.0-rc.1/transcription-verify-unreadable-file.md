---
title: Verifying a transcription model leaves a file it cannot read where it is.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-verify-model-unreadable
---
A failed read (permissions, a disk error) was taken for damaged bytes: the file went to quarantine and the model had to be downloaded again. It is now named in the answer and left in place.

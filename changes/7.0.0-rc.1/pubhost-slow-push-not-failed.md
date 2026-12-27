---
title: A slow push of the Publication API is no longer reported as failed while it goes live.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
The work system waited 15 minutes for the upload and the installation together, and the publication host accepted an upload of up to 15 minutes. Over a slow line the panel could say the push failed while the release went live. The work system now waits up to 25 minutes, and the panel up to 40 for the whole round.

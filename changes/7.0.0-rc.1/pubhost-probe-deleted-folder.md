---
title: A probe file inside a deleted folder is refused.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
Files in a `deleted` folder are never served, so using one as the unpublished probe file made the gate check pass whatever
the media rules did. Choose another file if the check of a host now says *unknown* for this reason.

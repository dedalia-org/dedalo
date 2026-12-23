---
title: A video fragment that cannot be downloaded says why.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-12-11-media-rotate-fragment-bounds
---
*Download fragment* answered with a general server error whatever the reason. It now names it: the index
entry has no time codes around it, the version cannot be used, or every lane is busy and the download can be
repeated. The button with watermark always failed on recordings with sound only; it now says that there is no
picture to mark.

---
title: Shifting all time codes of a transcription no longer merges marks that are out of order.
type: fixed
audience: user
date: 2026-12-11
wc: WC-2026-12-11-grid-duration-tc
---
The time-code tool's **change all time codes** rewrote the marks one value at a time, so a transcription whose marks were not in time order in the text (a correction, a pasted passage) ended with several different marks on the same time. Each mark is now shifted from its own value in one pass. A shift that rounds the milliseconds up now carries into the seconds instead of writing a four-digit millisecond value that is no longer a time-code mark, and every time code the engine writes stays between 00:00:00.000 and 99:59:59.999.

---
title: Propose probe files reads at most 5 000 directory entries, however many files a media folder holds.
type: fixed
audience: admin
date: 2026-12-11
---
On a publication host's panel, **Propose probe files** looks through the public-quality media
folders for one published and one unpublished file. It stopped after 5 000 entries, but it
first listed and sorted each folder whole, so a flat folder (a quality with no per-folder
item limit) holding hundreds of thousands of files was read in full on every click. Each
folder is now read one entry at a time and the reading stops at the 5 000-entry bound. The
files proposed are the first in name order among the entries read, rather than across the
whole folder; the panel still checks both files before it saves them.

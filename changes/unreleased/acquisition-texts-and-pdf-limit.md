---
title: Auction lot texts keep their line breaks.
type: fixed
audience: user
date: 2026-12-24
wc: WC-2026-12-23-acquisition-rerun-completes
---
Lots from biddr.com, aureo.com and jesusvico.com, and the lot lists of numisbids.com, lost the line breaks of their
description, so words and numbers ran together (`RIC 20718 mm` for `RIC 207` and `18 mm`) and the catalogue number
could be read wrong. In a journal import, a PDF that no longer fits in the 200 MB of one import now says to import
the same publications again, not that the file is too large.

The same holds for every error message: one that could not be completed showed its raw placeholder (`${max}`). The server's own sentence is shown instead.

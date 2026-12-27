---
title: Auction import keeps the whole description and reads weights and catalogue codes as printed.
type: fixed
audience: user
date: 2026-12-24
wc: WC-2026-12-24-acquisition-lot-values
---
- The description of a lot goes complete to **Public remark**, also when its obverse and reverse were
  copied to their own fields. Ruler, mint, denomination, references and grade were lost before. A
  legend with the letters AR or AE no longer cuts the reverse short.
- What a description prints in angle brackets (`<title page>`) is kept, and its lines are shown one
  under another. Before, the text could be cut there and the lines ran together. A Zotero text of
  several lines keeps them too.
- `3,110.35 g`, `3.110,35 g` and `1.25 kg` are stored as 3110.35 and 1250 grams (they became 3.11 and
  1.25). A weight that can be read two ways (`1,234 g`) is left empty and shown on the lot's line.
- `RIC 207b` is looked up as `207b`; it was linked to the Type `207`.
- The date in the heading of a jesusvico.com or aureo.com listing card is read.
- A listing address copied from page 3 is read from page 1. Page 1 was skipped before, without a word.

Lots already imported are not changed: check heavy pieces and lettered codes. See
[Auction import](./using/tools/using_numisdata_acquisition.md).

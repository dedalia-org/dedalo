---
title: Published texts no longer link to records that are not published.
type: security
audience: user
date: 2026-12-13
wc: WC-2026-12-11-diffusion-hop-target-frontier
---
A transcription or other text can mark another record: an svg glyph, a reference, a person or a note. When the text was published, each mark kept the address of the record it named, and an svg glyph kept that record's image path, even when the record itself was not published. A published text now keeps a mark's address only when the record it names is published. Otherwise the mark stays but its data is emptied, and an svg glyph shows no image. A publication run that skips the publication state check keeps every link.

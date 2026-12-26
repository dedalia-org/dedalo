# WC-2026-12-24-diffusion-raw-iri-title — an iri column published without an iri parser carries the label of a link that stores no title

- **Date:** 2026-12-24.
- **Decision:** owner request (publication equal to the v6 one for numisdata29). Code:
  `src/diffusion/resolve/resolver.ts` (`withIriTitles`).
- **Shape before (PHP):** the title was stored in the item: `{"id":1,"iri":"…","title":"Nomisma"}`.
  The v7 data keeps it in the label frame (dd560), and TS before this entry published the item
  alone: `{"id":1,"iri":"…"}`.
- **Shape after (TS):** a column with no `parser_iri::*` step publishes each stored item, plus
  `title` (last key) from the label frame when the item holds no `title` key. A stored title is
  kept as it is; an item with neither publishes none.
- **Unchanged:** columns formatted by `parser_iri::*`, where the label is the only title.
- **Reason:** the title is part of the published link; only its storage moved.
- **Gate reconciliation:** no fixture edit. Gate: `test/unit/diffusion_ddo_hop_native.test.ts`
  (`links`). Repair on an install: publish again the elements with raw iri columns.

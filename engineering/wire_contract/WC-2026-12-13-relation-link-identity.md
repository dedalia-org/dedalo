# WC-2026-12-13-relation-link-identity — re-persist (gate 0) asks the link identity, not the address

- **Date:** 2026-12-13 (RC deep delta re-audit RCY-170, lane C1).
- **Decision:** REMEDIATION §0 rule 1 — one predicate for "the same link".
- **Shape before:** a relation `set_data` replays the whole array through the insert
  door with the stored array as the re-persist baseline; gate 0 called a locator
  "already stored" when its ADDRESS (section_tipo + section_id, plus main item for a
  caller-paired frame) matched a stored one, while the dedup keyed on type / tag_id /
  lang / id_key. A net-new variant of a stored target — another `tag_id`, another
  `type`, an import frame (no caller pairing) for another main item — skipped every
  constraint gate, `data_limit` included: `set_data [X, X+tag_id:1, X+tag_id:2…]` grew a
  `data_limit: 1` component unboundedly, where insert/append refuse.
- **Shape after (TS):** ONE predicate, `relations/save.ts` sameRelationLink, asked by
  the dedup, gate 0 and the replace's id adoption (adoptStoredLocatorIds): a frame
  (dd490 on either side) by `dataframeEntriesEqual` (type, address, slot, main
  component, id_key — pairing or not); any other link by the address (locator law,
  loose section_id) + `type` + `tag_id` (+ `lang` when translatable), absent ≡ null ≡ ''.
  Only a locator EQUAL to a stored link is written back unjudged; such a variant is
  judged as net-new and refused `relation.insert_refused` (400) at the cap.
  A pure re-persist — including a component over a limit tightened after the fact, and
  a string-vs-int `section_id` — is unchanged.
- **Reason:** the cap and the other constraint gates police growth; an address-only
  identity let growth pass as a re-persist.
- **Gate reconciliation:** `test/unit/relation_link_law_native.test.ts` legs E, F.
  The id-adoption twin keeps its gates (save_set_data_relation_native,
  relations_save_dataframe_identity_native). No parity fixture replays such a set_data
  → no fixture change.

## Addendum 2026-12-13 — review fold: a pairing-less frame is capped per ITS main item

- A frame that arrives without caller pairing (import, maintenance) is now judged in the cap
  scope of its own `main_component_tipo` + `id_key` (the caller's pairing still wins when
  given; a legacy frame with no `id_key` falls back to the slot). Before, such a frame was
  counted against the whole slot: once gate 0 stopped waving address-equal frames through,
  a CSV `set_data` giving item 2 the same rating target item 1 already holds was refused
  `selection_limit` on a `data_limit: 1` slot. It is accepted now; a second frame for an item
  that already holds one is still refused. Gate: `relation_link_law_native` leg F.

## Addendum 2026-12-23 (RDA-230)

The links a `set_data` writes back are counted before any new one is judged, whatever their order in the list. A new
link listed before the stored ones was judged against an empty set and accepted, so a capped component grew by one at
each save. The outcomes keep the submission order. Gate: `relation_link_law_native` E″ and F.

## Addendum 2026-12-24 — a frame is a frame only in a dataframe slot (RDA-1787)

- **Before:** the cap scope was read from the entry sent: an insert with `type:'dd490'` + `main_component_tipo` /
  `id_key` on an ordinary portal was counted as the frame of an item, so `data_limit` never applied to it. The
  stored entry then read as a frame, and a Time Machine restore of the portal left it out.
- **After:** a NET-NEW entry with a frame's keys (`type:'dd490'` or `main_component_tipo`) on a component that is not
  a `component_dataframe` is refused: `relation.insert_refused`, `details.constraint:'frame_on_other_model'`,
  nothing stored. One already stored is written back unjudged, as every stored link. The per-item cap applies only
  to `component_dataframe`.
- **Gate:** `relation_link_law_native` E‴. TS-only; no fixture sends one.

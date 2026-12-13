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

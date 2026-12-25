# WC-2026-11-30-item-id-law — client item ids are bounded, no save leaves two items one id, add_new_element and duplicate never reuse a retired id

- **Date:** 2026-11-30 (RC deep audit RCX-155, RCX-306, RCX-309).
- **Decision:** DEC-12 (gated: `test/unit/item_id_law_native.test.ts`).
- Code: `src/core/section/record/item_id_law.ts` (`ITEM_ID_MAX`, `clientItemIdRefusal`,
  `introducedDuplicateIds`), `save_component.ts` (legs A and B), `relations/save.ts`
  (`applyAddNewElement`), `duplicate_record.ts` (`cloneItemCounters`), `db/matrix_write.ts`
  (`allocateComponentItemId`, `absorbComponentItemIds`).
- **Shape before (TS):** an `id` in a save value (`insert`/`update` value, `set_data` item) was
  stored as sent — any number, `'abc'`, `0`, `2147483647`; the latter raised the item counter to
  int4 max and every later id-less insert on that component of that record failed with Postgres
  22003 (500). An insert naming a stored id, an update re-addressing an item onto a sibling's id
  and a `set_data` repeating an id were stored as two items with one id. `add_new_element` gave
  the new link `max(stored id) + 1` (reusing a removed item's id); a duplicate set the clone's
  counter to `max(copied id)`.
- **Shape after (TS):**
  - **A.** a value item's `id` is absent, `null`, `''` (minted by the engine) or a positive
    integer `≤ ITEM_ID_MAX` (= 2147483647 − 2^24; a numeric string is read as its number).
    Anything else → `request.invalid_data`, the component named, before the transaction (nothing
    written, counter unmoved). An `update`/`remove` TARGET (`change.id`) is an address, not
    judged.
  - **B.** the value a save writes holds no (`lang`, `id`) pair more often than the stored value
    did → otherwise `request.invalid_data`, rolled back. Translations share ids by design (the
    pair is keyed on `lang`); a duplicate already stored may be re-sent.
  - an `update` with no target id whose VALUE names an item already stored (same lang slice)
    addresses that item — replaced, never appended beside it (the MCP `dedalo_save_component`
    door documents `value: {id, value, lang}` with `item_id` for remove only). A value naming
    no stored item still appends, as before.
  - `add_new_element`'s link takes its id from the component counter (the save's id safety
    net). The temporal-scratch door, which has no record and no counter, keeps the
    position-local id it always produced.
  - a duplicate's per-component counter = max(source counter, largest copied id, largest
    `id_key` a copied frame pairs to that component).
  - a counter at the int4 ceiling → typed `internal.invariant` naming the component (was 22003);
    `absorbComponentItemIds` of an id past int4 → `request.invalid_data` (was 22003).
- **Not migrated:** stored duplicates and stored over-bound ids stay as they are; a curator can
  still edit them (leg B judges only what a save introduces).
- **Gate reconciliation:** TS-native only; no frozen fixture replays these saves.

## Addendum 2026-12-01 (W5 checkpoint 071c84322e #5) — leg A is not asked of an append-import save

- **Shape after:** `assertClientItemIds` (leg A) returns without judging when the save is an
  APPEND IMPORT (`SaveRequest.appendImport`, set only by the CSV and RDF import executors). Its
  incoming ids are FILE ids — pairing keys for the executor's `appendedIdMap`, e.g. the iri label
  key `#t012-label:<lang>:<n>` (import_iri_label.ts `appendLabelKey`) — and the merge strips every
  one before anything is stored (append_merge.ts). The ids an append stores are the engine's
  allocation or the executor's pre-allocated ones; leg B still judges the written value.
- **Before:** leg A refused the label key (`item id "#t012-label:lg-nolan:0" is not an integer`),
  so a CSV APPEND of a labelled iri rolled the row back.
- **Gates:** `import_iri_label_native` CSV APPEND 9 / 9b (red before, green after);
  `item_id_law_native` (a non-append save naming a non-integer id still refused).
- **Response shape:** unchanged for every non-append save.

## Addendum 2026-12-25 — a `set_data` names a translated item as its translations are (RDF-34)

- **Before:** `set_data` of one language of a translatable literal gave every id-less item that was new,
  changed or moved a fresh id. The item was cut from its translations and from the frames paired to them,
  although `insert`, `update` (with a `key`), the CSV append and the temporal door all share the id.
- **After** (`src/core/section/record/save_delta.ts` `replaceLiteralItems`,
  `src/core/concepts/item_value.ts` `pairWithTranslations`): an id-less item whose value the language
  already holds keeps that id, also when it moved in the list; a changed one keeps the id that its own
  language's item at that position shares with a translation (this list may have another order or length);
  a new one takes the id the other languages hold at its position; an id another item of the language has is
  never given twice, so the last resort is a fresh one. An id the caller names is written as sent. Media items (an id of their own in every language) and components
  without a language lane are unchanged.
- **Doors:** every caller of `saveComponentData` with `set_data`: CSV replace, the mapped imports (MARC21,
  Zotero), RDF, MCP, the tools. `tool_propagate_component_data` drops its own copy of the rule.
- **Not migrated:** items already stored under separate ids stay so.
- **Gates:** `save_multilang_siblings` (RDF-34), `item_value`, `item_id_law_native` (I),
  `tool_propagate_component_data_drive` (RDF-9). No frozen fixture replays these saves.

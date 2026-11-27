# WC-2026-11-27-subtitles-store-sanitized — a tool-declared rich-text store (tool_subtitles `subtitles_component`) is sanitized at the save door

- **Date:** 2026-11-27 (owner ruling SUBTITLES — rulings sheet 2026-11-27: "sanitize at the
  server save door (stored-XSS class)").
- **Decision:** owner ruling. DEC-12 gate: `test/unit/subtitles_store_sanitize_native.test.ts`;
  unit: `test/unit/html_sanitize.test.ts` (`mapRichTextLeaves` / `mapRichTextStoreChanges`).
- **Extends:** `WC-2026-10-11-rich-text-sanitizer-tokenizer` (the sanitizer) and WC-042 (media
  src persisted relative) to a new class of stored value.

## Shape before

tool_subtitles keeps its subtitle model in the component (today a `component_json`) its
`properties.tool_config.tool_subtitles.ddo_map` names by role `subtitles_component`. A
component_json's render class is `text`, so `applyWriteValueGates` stored the value VERBATIM.
The tool's client renders every non-`tc` block (`case 'text': default:`) through the
transcription's `html` render class — markup passed through unescaped, then handed to CKEditor
as initial data; arrays element-wise. Any client posting `set_data` to the save door, or a Time
Machine replay of such a row, planted stored XSS for every viewer of the tool.

## Shape after

A component a tool DECLARES as a rich-text store — `src/core/tools/rich_text_roles.ts`
`RICH_TEXT_TOOL_ROLES` (today one row: `tool_subtitles` / `subtitles_component`), read from the
ontology `properties.tool_config` bags AND the effective dd996 / dd1324 overrides, each named
tipo resolved to its data tipo — has EVERY string leaf of its value, at any depth, passed
through the same transform as a text_area save: `sanitizeRichText` then `relativizeMediaSrc`.
A block is byte-equal to what a text_area stores for the same string. Object keys, numbers,
booleans and null are untouched; `tc` timecodes and the `text`/`tc` type strings hold no markup
and come back unchanged; benign content is byte-identical and a re-save is idempotent.

Keyed on the declared ROLE, never on the model: a component_json no tool declares is still
stored verbatim. The index is rebuilt on any dd_ontology write and on any tool-config
generation bump (a dd996 / dd1324 edit), so a new declaration takes effect on the next save.

Doors: every writer that reaches `applyWriteValueGates` — the save door, automatic translation,
the Time Machine component and whole-record restores, the bulk revert (incl. its
`judgeReplayedValue` judgement) and the undelete door. Values stored before this entry are
NOT swept (the ruling covers the save door); they are cleaned when re-saved or replayed.

Client effect: none for benign content; hostile markup comes back cleaned in the save echo and
every later read. The tool's own client save (`tool_subtitles.save_value`) is still a stub —
unchanged by this entry.

## Gate reconciliation

- `test/unit/subtitles_store_sanitize_native.test.ts` (situation `zzsub`): S1 hostile blocks
  stored clean and byte-equal to the text_area save; S2 other-type / untyped / markup-bearing
  `tc` blocks sanitized; S3 nested arrays and a non-array lang slot; S4 benign byte-identical +
  idempotent; S5 an undeclared component_json verbatim; S6 / S6b the role collector and a real
  dd996 override (honoured only while it stands); S7 a hostile TM row replayed clean, its own
  TM row gated; S8 a mid-run declaration takes effect; S9 split-origin media src relativized.
- Parity: no frozen fixture carries a subtitles store write. **Re-harvest: none; fixture edit:
  none.**

## Reason

Owner ruling: the render path executes this markup; no client may store it.

# WC-2026-11-12-translation-write-value-gates — automatic translation stores its result gated like a save

- **Date:** 2026-11-12 (T1-14 / OX7).
- **Before:** `tool_lang` / `tool_lang_multi` `automatic_translation` (server engines, e.g.
  Babel) stored the target-language items as the provider returned them, through the
  model-agnostic record chokepoint (`persistRecordKeys`), past the write engine's value gates.
  Babel's own post-processing is PHP `strip_tags` with a tag allowlist: it KEEPS attributes
  (`<p onmouseover=…>`), and its entity decode turns text a curator typed literally
  (`&lt;strong onmouseover=…&gt;`, stored harmless) into LIVE markup. A `component_text_area`
  is rendered unescaped by the client, so the translated slot was a stored-XSS vector; on a
  split-origin install an absolute `webBase` media `src` was stored too (a WC-042 violation).
- **Now:** the target items pass `gateComponentItems`
  (`src/core/section/record/write_value_gates.ts` — the ONE home of the value gates, shared
  with the save door): an `html` render class is sanitized (WC-2026-10-11 sanitizer) and its
  media `src` relativized (WC-042), byte-for-byte the form a save of the same value stores; a
  `component_password` is hashed; any other model is untouched. PHP parity:
  `component_text_area::save` (`clean_text`), which tool_lang called. The Time Machine row of
  the target lane holds the gated value. A result whose visible text is EMPTY after the gate
  (e.g. only `<script>`) is refused as `translation.empty_result` (nothing written, no TM
  row) — see the addendum on WC-2026-11-10-translation-empty-result. OTHER languages of the
  component are never rewritten (their own TM lanes, WC-2026-09-27 "two lanes"); values
  stored by earlier translations are not repaired (owner decision pending).
- **Client effect:** none for a clean translation. A hostile or attribute-carrying result is
  stored cleaned; a result that is nothing but stripped markup answers 503
  `translation.empty_result` instead of blanking the language.
- **Gates:** `test/unit/translation_write_gates_native.test.ts` (cross-door byte parity with
  the save door, the real Babel round trip, empty-after-gate refusal, TM value, benign and
  other-lane controls, non-html model untouched),
  `test/unit/text_area_media_src_split_origin.test.ts` (the translation door stores the same
  relative `src` as the save door, split and same origin),
  `test/unit/component_value_gate_census_tripwire.test.ts` (every chokepoint writer
  classified; gated writers reach the gate).

## Addendum 2026-11-17 — the Time Machine restore doors are gated too (C58)

Neighbour N1 closed: `tool_time_machine.apply_value` (component restore, whole-record restore,
dataframe replay) passes its image through the same gates —
`WC-2026-11-17-tm-restore-value-gates`. The census's `replays_stored_image` verdict is gone. A
translated value stored raw before this entry is cleaned when a restore replays it; values at
rest are still not repaired.

## Addendum 2026-11-18 — the bulk revert is gated too; every chokepoint entry is censused (C58)

Owner ruling 2026-11-18 ("every save the same way, no exceptions"): the bulk revert's four
writers pass the same gates, and the census's `exact_revert` verdict is gone —
`WC-2026-11-17-tm-restore-value-gates`, addendum 2026-11-18. The census now derives its entry
list from `record_write.ts` (every exported `persist*`), so no chokepoint entry is "named, not
derived" any more; the vocabulary is `gated` / `non_literal`, shrink-only.

## Addendum 2026-12-24 — Babel's elements are removed BEFORE its entities are decoded (RDA-905)

- **Before:** the service's answer was entity-decoded and then passed through a PHP `strip_tags`
  twin, so a literal `<` followed by a character (`&lt;5 g`, `<unknown mint>`) became a tag: the
  value was cut there, stored, and answered as a success.
- **Now:** known elements (and the `<apertium-notrans>` wrapper) are removed first, any other `<` is
  a character, and the entities are decoded last; an `html` value keeps `&lt;` `&gt;` `&amp;`. The
  value of a plain-text component is sent to the service entity-encoded and stored as plain
  characters. What the sent value itself held as markup (`<o:p>`, `<!-- … -->`) is markup in the
  answer too, and is removed as before.
- **`count: 0`** keeps its meaning (nothing stored), the clients now read it, and it is also the
  answer for a source whose values are all blank: they were sent to the service, and the blank
  result was stored over the target language.
- **What stays true:** the provider's result is never trusted as stored form; the gates above still
  run on it. Text a curator typed as `&lt;strong …&gt;` now stays that text instead of being cleaned
  away.
- **Gate:** `test/unit/translation_pipeline_native.test.ts` (round trips over services that encode
  their answer in different ways), `test/unit/translation_write_gates_native.test.ts` A2.

# WC-065 — `related_search` response + text_area `tags_persons`/`related_sections` restored, TS-native shape (2026-07-29)

The v6 transcription helpers feed — `data.tags_persons` (the per-person insert
buttons / Ctrl+N shortcuts of the persons modal) and `data.related_sections`
(the modal's record grouping, the tools' parent-record `<select>`, the
tr_print header) — was never produced by the TS server. Restored (emit hook on
`component_text_area` EDIT data, gated on ontology `properties.tags_persons`;
dispatch route for `source.action:'related_search'` in
`section/read_facade.ts`; producer `src/core/resolve/related_sections.ts` +
`src/core/components/component_text_area/tags_persons.ts`), with a NORMALIZED
shape rather than PHP's mixed one:

- the sections item uses the **`value`** key (`{typo:'sections', tipo,
  section_tipo:[], value:[locators]}`) — the key the shipped v6-era CLIENT
  reads (`render_persons_list`, `render_related_list`). Late-PHP
  `sections_json.php` had switched this envelope to `entries`, a shape that
  client could never read — the TS server serves the client's contract, not
  the frozen PHP one;
- the sections item is **ALWAYS present**, `value: []` on zero hits (PHP
  omitted it, which made the persons modal bail even when the host record's
  own persons existed);
- **every `section_id` in the payload is a STRING** — the clients group with
  strict `===` against string ids (`instances.js` section_id is a string);
  PHP emitted mixed int/string;
- per-column data entries carry `{model, tipo, section_tipo, section_id,
  value: string[]}` — flat resolveCellValue strings (0..1 elements), which
  the two primary consumers `join(' | ')` raw. `tool_tr_print` (which
  expected `{value}[]` objects) got a one-line accommodation
  (`item?.value ?? item`);
- context lists, per referencing section, the SECTION entry FIRST
  (`{model:'section', tipo, section_tipo, label}`), then one
  `{model, tipo, section_tipo, label}` entry per relation-list column —
  column source = `getRelationListColumns` (section_map `relation_list`
  scope, else the legacy `relation_list` ontology node), the same source the
  Referencias panel uses;
- `tags_persons` elements are the PHP shape verbatim (`{type:'person',
  section_tipo, section_id (owning record), tag, role, full_name, state,
  tag_id, label, data:{person locator}}`), tag bytes identical to
  `TR::build_tag` on real data (label defensively '-'→'_' + 22-char capped,
  which PHP skipped — the grammar requires it);
- the person LABEL is the TARGET SECTION's own label, not a hardcode: it
  resolves through the standard term resolver (`getTermByLocator`, scope
  `default` with the main/thesaurus/relation_list fallback walk) against the
  people section's section_map (rsc197 → rsc1023) — the same label every
  relation list shows for that record, in the section's own component order
  and `fields_separator`. Initials generalize PHP's 3+2+2 rule to that word
  order (first word 3 chars + next two words 2 chars each). PHP instead
  hardcoded `rsc85`/`rsc86` for every install (`get_tag_person_label
  $ar_tipos`); that pair survives only as the fallback for a target section
  whose section_map resolves no term scope.

Gates: `test/unit/tags_persons.test.ts`,
`test/unit/read_facade_routing.test.ts` (related_search block).

## Addendum 2026-11-28 — the embedded related_sections is principal-scoped

The `related_sections` / `tags_persons` the text_area emit hook embeds in EDIT data (read and save echo)
now take the reader's scope, as `related_search` does: out-of-scope referencing records are absent, and
with no principal the sections item fails closed to `value: []` (still data[0], per this entry). See
WC-2026-11-28-text-area-emit-persons-scoped.

## Addendum 2026-12-17 — person tag cuts count code points (RCZ-104)

The initials (3+2+2) and the tag's 22-unit label were cut by UTF-16 `slice`: a name with an
astral character (𠮷, U+20BB7) at the cut left a lone surrogate in the tag, and every later save
of the transcription was refused (not storable text). The initials now count CODE POINTS; the
label keeps the grammar's 22 UTF-16 unit cap (`[^-]{0,22}`) and drops a code point that would
cross it, never half of one. ONE clip for both sides: `client/dedalo/core/component_text_area/js/tag_label.js`
(`safe_tag_label`), imported by the server person tag (tags_persons.ts) and the client's
`build_data_tag`. Byte change only for names with astral characters at a cut. Gate:
`test/unit/tags_persons_code_points.test.ts`.
The clip does not trim (review-diff 2026-12-17): the client's `build_data_tag` kept a typed label's
whitespace before RCZ-104 and still does; the server person tag trims before clipping
(`safe_tag_label(label.trim())`). Gate leg 5.

**Addendum 2026-12-23 (RDA-149):** a tag label keeps quotes and `&`; only `<` and `>` are dropped (and a hyphen is
written `_`, as before). The editor rebuilds every mark at each change, so the wider strip rewrote the labels of tags
nobody touched. The renderer escapes the label. Gate: `sec7_s3_wave9_client_xss_native`.

## Addendum 2026-12-24 — `section_id` is an integer in the payload (RDA-1165)

The bullet "every `section_id` in the payload is a STRING" is repealed: since
WC-2026-08-10-section-id-int-canonical every record address in the `related_search` answer and in
`tags_persons` (`section_id`, `data.section_id`, the locators of `value`) is an integer. Only the locator
written inside the tag text (`[person-…-data:{'section_id':'2'…}:data]`) keeps the quoted form. Gate:
`test/unit/tags_persons.test.ts`.

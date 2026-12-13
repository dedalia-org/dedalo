# WC-2026-11-30-tag-html-one-pass — text tags render in ONE pass over the stored text

- **Date:** 2026-11-30 (RC deep audit, RCX-041 server + RCX-177 client twin; W5).
- **Decision:** DEC-12 (gated: `test/unit/tag_html_one_pass_native.test.ts` — every ordered
  family pair with a hidden `onload=…` head, parsed by Bun's HTML5 tokenizer: no attribute but a
  badge's own; the old multi-pass body is 37 red. `test/unit/tr_mark_scan_native.test.ts` Part B
  now pins the ONE-PASS semantics with the retired regexes as its oracle (red on the old engine).
  Client: `client/dedalo/test/client/js/test_tr_mark_scan.js` nested-head case, DOMParser).
- **Shape before (TS + client):** `addTagImgOnTheFly` / `tr.add_tag_img_on_the_fly` ran one
  replace pass per family (indexIn … lang) over the previous pass's OUTPUT. A later family's head
  inside an earlier family's payload matched INSIDE the `data-data` attribute already built and its
  replacement closed that attribute's quotes: stored text with no `< > " '` (kept by the save
  sanitizer) rendered an `<img>` with an attacker-chosen `onload` — in lists, TM cells and the
  PUBLISHED html.
- **Shape after:** at each `[` of the ORIGINAL text every family is tried in the same precedence
  order (indexIn, indexOut, referenceIn, referenceOut, tc, svg, draw, geo, page, person, note,
  lang), anchored there; the first match is replaced and the scan resumes after it. Output for any
  text without nested marks is byte-identical. A mark nested in another family's payload now stays
  escaped text inside that payload.
- **Response shape:** unchanged for every well-formed text; only nested-mark texts render
  differently (one badge, the inner head as escaped data).
- **Gate reconciliation:** no parity fixture holds a nested mark; no fixture change.

## Addendum 2026-12-13 — the payload grammar is PHP PCRE's: only `\n` ends a payload

- **Owner ruling (2026-12-13):** "Yes, match PHP: only \n ends".
- **Shape before (TS + client):** the scanners (`src/core/resolve/tr_mark_scan.ts`, its client
  twin `client/dedalo/core/common/js/tr_mark_scan.js`) and the single-mark parser
  (`tag_grammar.ts`) mirrored the JS regexes: `.` refused `\n`, `\r`, U+2028 and U+2029. A mark
  whose payload held one of the last three was plain text to the engine and the editor, but a
  live tag to PHP PCRE (`.` refuses `\n` alone) — the grammar's origin, and what a PHP
  front-end reading published text runs.
- **Shape after:** `\n` ONLY ends a payload, on the server, in the client (`tr.get_mark_pattern`
  sources spell the payload `([^\n]*?)`, so a `mark_regexp` falling back to its own regex agrees
  with the scanner) and in `tag_grammar.ts`. Every door reads the wider grammar: the HTML render
  (editor, lists, TM, published html), deleteMarks / subtitles / babel / tag statistics, the
  indexation-grid fragment (its between-marks `(.*)` is `[^\n]*` too), the save-time locator
  law, the tags widget, the diffusion public door (see
  `WC-2026-12-11-diffusion-hop-target-frontier`, addendum of the same day).
- **Response shape:** unchanged for every text whose payloads hold no `\r` / U+2028 / U+2029; such
  a mark now renders as a badge (client), is stripped by deleteMarks, counted, and gated at the
  public door, as PHP did.
- **Gates:** `test/unit/tr_mark_scan_native.test.ts` (every retired regex is the oracle with its
  `.` read as `[^\n]`, the fuzz alphabet holds `\r` U+2028 U+2029; Part C adds hostile lines of
  openers reaching ONE closer behind `\r` / U+2028 / U+2029 / nothing — linear);
  `test/unit/redos_timing_proofs_core_native.test.ts` (tag_grammar oracles + a per-type `\r` /
  U+2028 / U+2029 accept, `\n` refuse leg); `client/dedalo/test/client/js/test_tr_mark_scan.js` (same
  oracle reading + a hostile-with-closer linear case), `test_tool_transcription.js` (person_tag
  oracle). Mutants: old terminator set in the server scanner (38 red), in `tag_grammar.ts` (1), in
  the client scanner (18 red, the hostile-with-closer leg included).
- **Gate reconciliation:** no parity fixture holds a payload with `\r` / U+2028 / U+2029 (all
  84 fixture files scanned, raw and JSON-escaped); no fixture change.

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

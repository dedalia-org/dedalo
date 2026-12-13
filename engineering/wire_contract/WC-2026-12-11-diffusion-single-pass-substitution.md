# WC-2026-12-11-diffusion-single-pass-substitution — published templates and reference tags substitute in ONE pass

- **Date:** 2026-12-11 (RC deep audit RCY-249 + RCX-038 rdf site; lane C6-RESOLVE, commit 2a3a715bf1).
- Code: `src/diffusion/resolve/resolver.ts` (`inlineReferenceLocators`, used by
  `get_diffusion_v5_references_html`), `src/diffusion/resolve/rdf_graph.ts` (`fillTemplate`, rdf
  `text_format` / `php_formula`).

## Shape before (PHP / previous TS)

- `get_diffusion_v5_references_html` rewrote each reference tag with
  `value.replace(mark, replacementString)`: JS read the replacement as a PATTERN, so a stored
  tags_reference locator value carrying `$'`, `` $` `` or `$&` expanded to text around the match
  (the published HTML carried duplicated fragments; N crafted tags doubled the value N times and
  the runner died out of memory). PHP `str_replace` inserted the JSON literally.
- An rdf `text_format` / `php_formula` template was filled by a `str_replace` chain over the
  RUNNING output (PHP did the same): a value carrying another placeholder's token (`${b}` typed
  in a title) was itself replaced by the next entry's value.

## Shape after (TS)

- Reference tags: one pass over the SOURCE text, spliced at each mark's own offsets; the locator
  JSON is inserted literally. Bytes equal the previous output for every locator without `$`
  sequences.
- rdf templates: one pass over the TEMPLATE; each `${id}` takes the first value of its id; a
  value is never re-read. A placeholder no entry names stays as written (as before). Bytes equal
  the previous output whenever no value carries a `${…}` token.

## Reason

What an editor wrote is what the public site shows; a published value must never be re-read as
syntax — and one record must not be able to kill the publication runner.

## Gate reconciliation

`test/unit/diffusion_reference_inline.test.ts`, `test/unit/diffusion_rdf_template_single_pass.test.ts`
(red under the old algorithms). No parity fixture carries either case; no re-harvest.

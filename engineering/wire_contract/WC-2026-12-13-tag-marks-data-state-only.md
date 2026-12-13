# WC-2026-12-13-tag-marks-data-state-only — a tag mark is rendered only where the stored HTML holds text

- **Date:** 2026-12-13 (RC deep delta re-audit RCY-024; the RCX-041 class, sibling path).
- **Amends:** WC-2026-11-30-tag-html-one-pass (the one-pass renderer) — same families, same
  precedence, same bytes for every mark in text.
- **Shape before:** `addTagImgOnTheFly` (server: list read, indexation grid, PUBLISHED
  `parse_tag_to_html`) and `tr.add_tag_img_on_the_fly` (client edit / mini views) replaced every
  `[`-mark of the stored HTML, inside tags too. A mark stored in an attribute value
  (`<img src="x" alt="[geo-n-1- onerror=alert(1)//-data::data]">`, kept by the save sanitizer — a
  mark is text to it) became a badge whose own `"` closed the host attribute; the label landed as an
  attribute of the editor's element (`onerror`, `style`), on the public site without Dédalo's CSP.
- **Shape after:**
  - server: marks render only in the tokenizer's DATA state — `tag_html.ts mapDataText`
    (Bun HTMLRewriter text nodes, raw-text bodies of script/style/textarea/title/xmp/iframe/
    noembed/noframes/noscript/plaintext excluded). A mark inside a tag, an attribute value
    (quoted or unquoted), a comment or a raw-text body stays LITERAL, byte for byte. The svg
    pre-scan reads the same runs (a mark in an attribute costs no resolution).
  - client: the same rule through `core/common/js/html_data_state.js map_data_text`, a hand
    tokenizer of the §13.2.5 states that decide where markup ends; differentially gated against
    the server's tokenizer.
  - MARK mode (`withholdRefusedTagAddresses`, the raw-text door) still walks the WHOLE text: it
    emits marks as text and blanks withheld payloads, so reaching an attribute only withholds more.
  - Text without `<` is unchanged (the whole string is text).
- **Not covered (not this engine):** the legacy PHP public API v1
  (`publication/server_api/v1/shared/class.TR.php add_tag_img_on_the_fly`) renders marks with the
  old whole-text rule.
- **Gate reconciliation:** `test/unit/tag_marks_data_state_native.test.ts` (every family × host
  attribute alt/title/data-x × double/single/unquoted + `>` inside quoted values, both renderers,
  judged by HTMLRewriter; comments + raw-text bodies; client tokenizer == server tokenizer
  differential). No parity fixture holds a mark inside an attribute.

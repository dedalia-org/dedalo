# WC-2026-12-23-served-text-preview-data-state — a truncated text preview is closed, sanitized markup (RDA-045)

**Adopted:** 2026-12-23 · **Area:** component_text_area list / Time Machine / fallback values, the
indexation grid's untagged fragment · completes SEC7-040

## Shape before (TS)

The preview could end inside a quoted attribute: the cut took any `<` for a tag, and the 16 KiB source
cap could split one. The client joins the entries and assigns innerHTML, so the next entry's
attribute text became live markup. A raw `<` was also dropped from the preview, and with an
apostrophe after it the following tags were shown as text.

## Shape after (TS)

- `servedTextPreview` returns `sanitizeRichText` of the cut: a fixed point of the save gate's own
  sanitizer, which always ends in the data state.
- A tag starts only where HTML starts one (`<` + letter, `/`, `!`, `?`); a comment ends at `-->`; a
  quote counts only after `=`. A raw `<` or `>` is text and stays in the preview.
- The source cap never ends inside a tag (list, edit placeholder, grid).
- Text with no raw `<`/`>`, no comment and nothing the save gate removes: byte-identical.

## Gates

`sec7_wave5_auth_xss_media_quarantine_native` RDA-045 (seven hand-built values and 400 generated ones ×
three lengths: closed, a sanitizer fixed point, and joined to a hostile second entry no live
element); `redos_timing_proofs_core_native` (scanner against its definition, linear).

**Fixture interaction (DEC-14b):** none known; no fixture was edited.

**Addendum 2026-12-23 (RDA-664):** the source cap counts text and tags. The base64 of an inline raster image is
replaced by one transparent pixel before the cap, only when the text passes it. When the cap still leaves text
out, the preview ends in `...` even if what is left of it fits. Gate: `text_area_emit_list`.

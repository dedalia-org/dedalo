# WC-2026-12-11-diffusion-xml-rdf-well-formed — published xml/rdf documents are well-formed XML 1.0

- **Date:** 2026-12-11 (RC deep audit RCY-243 = RCX-198 + RCX-199; lane C6-RESOLVE).
- Code: `src/diffusion/writers/xml_text.ts` (THE escaper — `escapeXml`), `src/diffusion/writers/rdf.ts`
  (`escapeXmlText`), `src/diffusion/writers/rdf_xml_serialiser.ts` (`escapeRdfXml`),
  `src/diffusion/writers/xml.ts` (`xmlInnerBlock` / `writeMergedXml`).

## Shape before (PHP / old engine)

- Text and attribute values were escaped `& < >` (+ `"` for EasyRdf) only: a C0 control
  (a Word vertical tab U+000B, U+0000–U+0008, U+000C, U+000E–U+001F), U+FFFE/U+FFFF or a lone
  surrogate was copied verbatim into the record file, the merged feed and the rdf/xml document.
  XML 1.0 forbids those characters even as references: every conforming parser rejected the
  file.
- The streamed xml merge (old engine `merge_xml_parts`) included a part whose root differs
  from the first part's (a run spanning objects + the persons they link) WHOLE — its own
  `<?xml …?>` declaration inside the merged root. Not well-formed.

## Shape after (TS)

- One escaper for xml AND rdf: an XML-illegal code point becomes U+FFFD (PHP
  `htmlspecialchars` `ENT_DISALLOWED`'s rule), then `& < >` (+ `"` where EasyRdf escaped it).
  Text without such characters: byte-identical.
- A merged part of another root nests as an element under the first root WITHOUT its
  declaration (trimmed, BOM dropped as before). Parts without a declaration: byte-identical
  to the old engine.

## Reason

A publication feed a parser refuses is no publication: one vertical tab in one title
took down the whole merged document for every consumer.

## Gate reconciliation

`test/unit/diffusion_xml_well_formed.test.ts` (strict structural reader: declaration only at
offset 0, every char an XML `Char`, balanced, one root). `test/unit/diffusion_rdfxml_writers.test.ts`
"streamed merge == frozen oracle" now compares against `expectedXmlMerge` — the frozen oracle
minus a nested part's declaration — and carries a mixed-root case. No fixture re-harvest: the
frozen store holds no xml/rdf file bytes.

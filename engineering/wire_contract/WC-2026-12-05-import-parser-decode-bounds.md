# WC-2026-12-05-import-parser-decode-bounds — a MARC21 record whose directory overlaps its data, or with more than 50 000 subfields, is refused per record

- **Date:** 2026-12-05 (RC deep audit RCX-006 / RCX-008 / RCX-083, lane W3).
- **Why:** `parseMarc` decoded every directory entry, so a directory of overlapping entries
  re-read the same bytes thousands of times: one 110 KB record → 41M subfield objects, 2.8 GB RSS,
  4.5 s. The RDF/XML attribute regex was O(n²) on a long name run (1 MB ≈ 25 min), and each
  namespace-declaring RDF element copied its whole scope (O(K×N)).
- **Shape before:** every MARC record was decoded whatever its directory said; a directory entry
  with a NEGATIVE length or start (`'-999'`) produced an empty field or read directory bytes as a
  field value.
- **Shape after:** `tool_import_marc21` → `import_files` / `parseMarc` refuses a record, into the
  door's per-record error list (`record <n>: …`, EXISTING code `request.invalid_data`, the same
  channel as the DATA-09 MARC-8 refusal), when
  1. its directory entries address, in total, more bytes than its data area holds (base address
     to record end) — message "MARC record directory addresses more field bytes than its data
     area holds (<n>). Its directory entries overlap or repeat; nothing was read from this
     record.";
  2. it holds more than `MARC_MAX_SUBFIELDS_PER_RECORD` (50 000) subfields.
  A directory entry with a negative length or start is skipped like any other corrupt entry.
  Sibling records import unchanged. Disjoint fields laid out of directory order still parse (a
  byte budget, not a sort rule).
- **Compatibility:** ISO 2709 fields are disjoint slices of the data area and a record is at most
  99 999 bytes (< 50 000 subfields), so no conforming record is refused. RDF/XML attribute
  reading (`parseXmlAttributes`), RDF namespace resolution (innermost own declaration wins,
  `xmlns:__proto__` still ignored) and the MARC trailing ` \t,:.` strip give identical answers
  (seeded differentials vs the retired code).
- **Gates:** `test/unit/import_parser_linear_native.test.ts` (14 legs: the audit record refused,
  overlapping directories linear, 400 seeded directories never decode past the record, negative
  entries cannot refund the budget, out-of-order fields parse, subfield cap at/over, strip and
  attribute differentials + N/4N, xmlns K×N linear + resolution). Mutants red: byte charge
  dropped, negatives admitted, subfield cap dropped, retired strip/attribute regexes, no
  whitespace skip, flat scope copy, outermost-wins.

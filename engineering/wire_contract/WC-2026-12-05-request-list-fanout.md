# WC-2026-12-05-request-list-fanout — a client list is walked once per distinct entry

- **Date:** 2026-12-05 (RC deep audit RCX-002; lane W3).
- **Why:** `dd_core_api.get_section_elements_context` built one full section block (the section
  context plus one structure context per permitted element) for EVERY entry of the client's
  `options.ar_section_tipo`, repeats included: ~58,000 copies of one readable tipo fit the 512 KiB
  options bag and built millions of context objects for one request. `get_tags_info` walked its
  `ar_type` the same way (one DB-backed resolution per copy).
- **Shape before:** without `use_real_sections`, `[S, S]` answered S's block twice; any number of
  distinct tipos was accepted. `ar_type: ['index','index']` resolved twice and listed a repeated
  unknown type once per copy in `unknown_types`.
- **Shape after:** `ar_section_tipo` is reduced to its distinct tipos in first-seen order before
  any block is built — `[S, S]` answers S's block once; more than 512 distinct tipos →
  `request.invalid_options` (refused, never cut). `ar_type` is walked once per distinct type, so
  `unknown_types` lists each unknown type once.
- **Compatibility:** the vendored client never sends a repeated tipo or type; the search panel
  sends a handful of sections.
- **Gates:** `test/unit/request_fanout_bounds_native.test.ts` (2000 copies = the one block, the
  513-distinct refusal), `test/unit/tags_info.test.ts` (15000 copies = one walk per type).
  Mutants (dedupe removed in either door): red.

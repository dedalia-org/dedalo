# WC-2026-12-06-import-files-matcher-and-ids — the free-name matcher is bounded and scoped; user-chosen import ids are bounded record numbers

- **Date:** 2026-12-06 (RC deep audit RCX-080, RCX-233, RCX-230, RCX-079 caller side; lane W11).
- **Why:**
  - RCX-080: a filename outside `[A-Za-z0-9 ._,-]` (an accent, parentheses, a leading `_`) made
    `tool_import_files`' free-name matcher search not-empty with limit `all`: every record of the
    target section, all ten jsonb columns, into the heap — once per file, and from one level-1 read.
  - RCX-233: `get_media_section_match` (a READ, level 1) answered record ids across projects: an
    exact-filename existence oracle.
  - RCX-230: enumerate mode created a record at section_id 0 from `0-x.jpg` (unaddressable,
    unrevertable).
  - RCX-079: a CSV key, an enumerated filename or a Zotero call-number address could raise the
    section's int4 counter to INT4_MAX; every later create in the section then failed.
- **Shape before:** matcher = engine search + JS comparison over the whole section; wire matcher
  unscoped; enumerate id = `Number(<leading digits>)`; import creates at any id ≤ INT4_MAX.
- **Shape after:**
  1. The matcher narrows in SQL (`db/matrix.ts readFirstItemBasenameCandidates`: the first stored
     filename item IS the basename, starts with `<basename>.`, or holds it after `/` or `\`; every
     value bound), selects id + that item only, at most `DEDALO_SEARCH_CLIENT_MAX_LIMIT`
     candidates; one more is REFUSED `resource.conflict` ("more than N records … may hold this file
     name"), never cut. The exact comparison (first item, any lang) is unchanged, so the answer for
     every in-window name is the same. An alias filename component is read under its data tipo.
  2. `get_media_section_match` reports only records `principalCanAccessRecord` admits (global
     admins: all). The import loop's matcher stays cross-project; its hits are still proven
     writable per record.
  3. Enumerate: the leading digits must be a record number (`parseRecordIdCell`, 1..INT4_MAX):
     otherwise the file is skipped with "'<digits>' is not a record number (1 to 2147483647).
     Ignored file". No record is created.
  4. CSV create (`import_csv.create`), the mapped executor's addressed create
     (`import_execute.address` — the Zotero call-number door) and enumerate
     (`tool_import_files.import_files`) ask `assertExplicitIdHeadroom` (W5,
     WC-2026-11-30-explicit-id-ceiling) before the create: an id more than 10 000 above the
     section's counter is refused `request.invalid_data` (CSV / mapped: a failed row/record; files:
     a file error), nothing created, the counter untouched.
- **Compatibility:** a CSV or Zotero export that addresses records far above the section's counter
  must now be imported by an operator who raises the counter deliberately first (counters panel);
  routine re-imports (ids at or below the counter) are unchanged.
- **Gates:** `test/unit/tool_import_files_bounds_native.test.ts` (narrowing excludes look-alikes /
  noise / non-first items, accented + parenthesised + `_`-led names match, >cap refused, enumerate
  grammar + `0-x.jpg`/`000.jpg` + headroom + control), `test/unit/import_explicit_id_headroom_native.test.ts`
  (CSV + mapped address past the gap / INT4_MAX refused, counter untouched; controls),
  `test/unit/action_scope_binding_native.test.ts` (wire matcher: B sees its record, A gets none).
  Mutants red: scope filter dropped, headroom dropped (files / CSV / address), call-site grammar
  dropped, cap dropped, SQL narrowing → TRUE.

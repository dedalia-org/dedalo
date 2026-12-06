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
- **Compatibility:** a CSV, Zotero or enumerate import that addresses records far above the
  section's counter is refused unless a GLOBAL ADMIN confirms the raise with the request option
  `confirm_large_raise: true` (addendum below); routine re-imports (ids at or below the counter, or
  within 10 000 above it) are unchanged. (Corrected 2026-12-06: this line first pointed to the
  counters panel, whose only action raises a counter to its data floor, never to a chosen target.)
- **Gates:** `test/unit/tool_import_files_bounds_native.test.ts` (narrowing excludes look-alikes /
  noise / non-first items, accented + parenthesised + `_`-led names match, >cap refused, enumerate
  grammar + `0-x.jpg`/`000.jpg` + headroom + control), `test/unit/import_explicit_id_headroom_native.test.ts`
  (CSV + mapped address past the gap / INT4_MAX refused, counter untouched; controls),
  `test/unit/action_scope_binding_native.test.ts` (wire matcher: B sees its record, A gets none).
  Mutants red: scope filter dropped, headroom dropped (files / CSV / address), call-site grammar
  dropped, cap dropped, SQL narrowing → TRUE.

## Addendum 2026-12-06 (review fold of 72cdbc1a9b)

- **The large-raise confirmation** (`src/core/tools/large_raise_confirm.ts`): the three doors read
  the request option `confirm_large_raise`; `largeRaiseConfirmed(principal, value)` is true only for
  `value === true` AND a global admin, and the door passes it as `confirmedLargeRaise` to
  `assertExplicitIdHeadroom`. A non-admin's confirmation (or any non-`true` value) is ignored: the gap
  refuses as before. The mapped executor stamps every `RecordAddress.largeRaiseConfirmed` from its
  `confirmLargeRaise` option judged in `importMappedRecords` (a door's own value is overwritten).
- **The narrowing is anchored to the LAST path segment** (`readFirstItemBasenameCandidates`): the
  segment after the last `/` or `\` IS the basename, or is `<basename>.<no further '.'>` — the
  fileBasename grammar exactly. `/<basename>` anywhere admitted `scans/<basename>_0001.jpg`, and a
  deep shared tree filled the refused window with false candidates. `<basename>.jpg.bak` is no
  longer a candidate (its basename is `<basename>.jpg`); the answer is unchanged.
- `freeNameCandidates(…, cap = CLIENT_MAX_LIMIT)` is exported for the gate (pinned window).
- **Census:** `test/unit/explicit_id_headroom_census_tripwire.test.ts` derives every explicit-id
  create site (`test/helpers/explicit_id_create_census.ts`): each is `user` (must ask the headroom
  before the create; gate named) or `engine` (reasoned).
- **Gates added:** enumerate/CSV/address — editor confirming refused, admin confirming creates,
  non-`true` value refused (`import_explicit_id_headroom_native`, `tool_import_files_bounds_native`);
  narrowing — backslash dir, non-string first item, deep look-alikes, `_`-led candidate set, alias
  `target_filename` read under its data tipo (look-alike control), cap pinned at 5. Refusal legs
  register every id they try. Mutants red: admin check dropped, truthy confirmation, confirmation not
  passed (CSV / address / files), alias resolve dropped, non-string branch dropped, backslash
  dropped, loose narrowing restored, cap ignored, census guard removed.

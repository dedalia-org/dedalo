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

## Addendum 2026-12-06 — review fold 17be5efb3e..79bfb54068 #3/#4/#5/#7/#8/#9/#10/#13

No wire change; the gates of this entry and of `WC-2026-11-30-explicit-id-ceiling` hardened.

- **`explicit_id_headroom_census_tripwire` is indexed and runs** (`engineering/TRIPWIRES.md`,
  `scripts/verify.ts`, hermetic tier — a source scan, verified DB-less). It now walks the shared
  write-path lister (floored), counts member / namespace / `as`-alias calls, requires each user
  door's gate to name the door's `door:` string, and adds THE CONFIRMATION'S PROVENANCE: every
  `confirmedLargeRaise:` / `largeRaiseConfirmed:` value is the judge's output, a judged field, or
  a parameter fed one. Planted controls for each shape; 5 mutants red.
- **The door's own address claim never counts** (`import_explicit_id_headroom_native`): a mapped
  record carrying `address.largeRaiseConfirmed: true` with no run confirmation is refused for the
  editor AND root, counter unchanged (red when the door's value survives the overwrite).
- **Zotero handler leg** (`tool_import_zotero_native`): `confirm_large_raise: true` through
  `apiActions.import_files` — a non-admin refused, nothing raised; root creates AT the call-number
  (red when the handler drops the option or forwards it raw).
- **Refusals assert the door**: `<door>: section_id` for `import_csv.create`,
  `import_execute.address`, `tool_import_files.import_files`.
- **Probe and candidate legs scoped**: the RCX-082 advisory-lock wait probe matches only a waiter
  on a key granted to the leg's own claim backend in this database (red with a wrong holder pid);
  the RCX-080 candidate sets are the suite's prior always-candidates ∪ the records minted, and the
  cap control is sized `CAP + 1 + always`.

## Addendum 2026-12-06 — review fold 33e3a9097d S2, S3 #5/#6/#7

No wire change (gate tightening only).

- **Judged field = a stamped field, named** (S2): a `x.largeRaiseConfirmed` read counts as the
  judge's only on an allow-listed `file#declaration:receiver` (`JUDGED_FIELD_READS` in
  `test/helpers/explicit_id_create_census.ts`: `import_csv_execute#executeCsvImport:request`,
  stamped by the csv tool's `importFiles`; `import_execute#addressedTarget:address`, stamped by
  `withRaiseConfirmation`); each stamping site must itself be a judged write. `ctx.options.x`,
  `body.x`, an unlisted `request.x` are refused.
- **The judge is the imported one** (S2): a `largeRaiseConfirmed(` call counts only in a file that
  imports it from `src/core/tools/large_raise_confirm.ts` and declares no local function / binding
  / parameter of that name.
- **Exported fed parameters refused** (S3 #6): its other-file callers are not judged by a per-file
  census, so the chain stops there loudly (two-file planted control).
- **Door asserted, not mentioned** (S3 #5): the gate must hold `<door>: section_id` inside an
  `expect(…)` chain, comments blanked (comment-only and bare-string controls refused).
- **Lock probe** (S3 #7): `holderPid` reset when the claim is released.
- Mutants red ×7 (allow-list ignored, import / local-shadow / parameter-shadow / export checks
  dropped, door matched anywhere, stamping site unchecked). TRIPWIRES.md row's honest limit
  corrected.

## Addendum 2026-12-06 — review fold 0d3bbc764a S2 (+ S3 #2–#11)

No wire change. The request option `confirm_large_raise` and its judgement are unchanged.

- **The confirmation's provenance is a TYPE.** `LargeRaiseConfirmation` is a branded boolean,
  declared in `src/core/db/explicit_id_guard.ts` (the door's contract, so db/ never imports
  tools/). It is carried by `assertExplicitIdHeadroom`'s `confirmedLargeRaise`,
  `RecordAddress.largeRaiseConfirmed` and `CsvExecuteRequest.largeRaiseConfirmed`. Its only
  producer is `largeRaiseConfirmed()`, which holds the one cast. A raw `true`, a request option,
  `judge() || raw` and `judge() ? true : raw` do not type-check. `address.largeRaiseConfirmed`
  and `request.largeRaiseConfirmed` are now passed as they are (no `=== true` re-derivation).
- **The lexical provenance census is retired** (S2 and S3 #2/#4/#6/#8/#9/#10/#11). This drops
  the judged-field allow-list, the judge-import and shadow checks, and the exported-parameter
  refusal. The gate keeps the headroom-door census, and adds:
  - **Brand integrity:** no cast to the brand, no alias of it, and no cast under a confirmation
    key outside its producer. Exactly one cast exists.
  - **Planted tsc control:** `test/helpers/large_raise_confirmation_planted.ts`, typechecked
    alone by the gate and by the whole-tree `tsc`.
- **Door assertion** (S3 #3/#5/#7): `<door>: section_id` must be a matcher argument of an
  `expect` chain with no `.not`. `expect`'s own message argument does not count.
- **Mutants red ×4:** brand removed, an extra cast in a door, `.not` ignored, message counted.
- **Honest limit:** an `any` value reaching a carrier type-checks (biome `noExplicitAny` is only
  a warning).

## Addendum 2026-12-06 — review fold e59b288c98 (S3 #1–#3)

No wire change.

- **Casts that never name the brand are flagged** (#1/#2): a cast to, or alias of, a carrier's
  confirmation type (`RecordAddress['largeRaiseConfirmed']`,
  `NonNullable<Parameters<typeof assertExplicitIdHeadroom>[3]['confirmedLargeRaise']>`), and an
  escape cast (`as never`, `as any`, `as unknown as`) anywhere in a file that carries a
  confirmation — it imports a carrier name (the brand, `assertExplicitIdHeadroom`,
  `RecordAddress`, `CsvExecuteRequest`, the judge) from its declaring module, or writes a
  confirmation key. The engine holds none today. Planted controls for each form, and for a file
  that carries nothing (not a finding).
- **The declaration exemption is one line** (#2): `explicit_id_guard.ts` is scanned like every
  file, with only its exact declaration line blanked (exactly once; a reworded line throws).
  Planted control: an alias-then-cast appended to the real file is found.
- **The planted tsc run is bounded** (#3): the repo's `node_modules/.bin/tsc` (not `bunx`),
  `timeout: 90_000`, `killSignal: 'SIGKILL'`, `exitedDueToTimeout` asserted false.
- **Honest limit (narrowed):** an escape cast made in a file that neither imports a carrier nor
  writes a confirmation key, handed on to a carrier through an untyped value, type-checks and is
  not seen.

## Addendum 2026-12-06 — review fold 679979e65a (S3 #6)

No wire change.

- **Carrier detection reads every import spelling.** A file carries a confirmation when it names
  a carrier MODULE (`explicit_id_guard`, `import_execute`, `import_csv_execute`,
  `large_raise_confirm`) in ANY module specifier — named or aliased (`{ X as Y }`), namespace
  (`import * as X`), default, dynamic `import()`, `require()`, `export … from` re-export,
  side-effect `import '…'` — whatever names it takes (a namespace or default import reaches
  every carrier name), or writes a confirmation key. The named-import-only form was dodged by an
  alias or a namespace import.
- **Angle-bracket escapes count:** `<never>x`, `<any>x`, `<unknown>x` next to the `as` forms. An
  angle bracket after an identifier, `)`, `]` or `>` is a type argument (`Promise<never>(…)`),
  not a cast, unless an expression keyword precedes it (`return <any>x`).
- **Planted controls:** each spelling, each angle form; type arguments and non-carrier modules
  (`import_executer.ts`, `executor.ts`) are not findings. The engine holds none.
- **Mutants red ×2:** detection back to the `from` form only; angle-bracket escapes dropped.
- **Honest limit (narrowed):** a file importing a BARREL that re-exports a carrier is not a
  carrier (the barrel itself is); an escape cast there, handed on through an untyped value,
  type-checks and is not seen.

## Addendum 2026-12-06 — review fold ab146cd5f8 (S3 #4)

No wire change. The census also reads an arrow-body angle escape (`() => <any>x` — the `>` of
`=>` no longer reads as a type-argument close) and a template-literal dynamic import
(`` import(`../tools/import_execute.ts`) ``). Planted controls for both; mutants red ×2.
Honest limit (narrowed): an INTERPOLATED template-literal specifier is not resolved.

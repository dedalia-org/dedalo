# WC-2026-12-13-import-files-matchers-scoped — every tool_import_files matcher answers only in the caller's scope; a file's writes are all authorized before the first one

- **Date:** 2026-12-13 (RC delta re-audit RCY-338, RCY-382 — the RCX-233 siblings — and RCY-177; lane C10; adversarial-review fold the same day: the candidate window, the role values, the ddo_map bound).
- **Decision:** extends WC-2026-12-06-import-files-matcher-and-ids item 2 (which kept the import loop's matcher cross-project).
- **Why:**
  - RCY-338: `get_media_section_match_from_souce` (a level-1 READ) walked the source record's
    locators into the target section and compared the stored filename of EVERY target record
    against the guessed name, unscoped: an out-of-scope image's filename was recoverable by
    repeated guesses (the content oracle RCX-233 closed on the other matcher).
  - RCY-382: the import loop's free-name matcher stayed cross-project; an out-of-scope hit was
    then refused by the record probe, whose sentence ("`<section>/<id>` is outside the caller's
    scope") reached `data.errors` — a cross-project existence + id oracle from guessed file names,
    no upload needed. The scope gate pinned the leak as expected.
  - RCY-177: in the match modes the media was ingested into a matched record BEFORE that target's
    role writes (setComponentsData) were authorized. A refused role (a caller-section role on a
    list-level launch, a third-section role, a denied pair) reported the file failed with its
    media and a dd800 run already on the first target; a retry imported it twice. Inside
    setComponentsData the same order held role by role.
- **Shape before:** `get_media_section_match_from_souce` → every matching target id (stored
  locator ids, a legacy string id as stored, duplicates kept). `import_files` match /
  match_freename: an out-of-scope filename hit → per-file error
  `<file>: tool_import_files.import_files: <section>/<id> is outside the caller's scope`; a role
  refusal after the first target's ingest → per-file error, media on target 1.
- **Shape after:**
  1. Both matchers take the principal, for EVERY caller (the wire reads and the import loop):
     a target record is compared and reported only when `principalCanAccessRecord` admits it;
     the relation-driven matcher walks the source record only when the caller may read it (an
     unreadable source answers `[]`). `get_media_section_match_from_souce` answers distinct
     integer ids. The free-name matcher's bounded candidate window is taken AFTER the read scope
     (the scope rides in the candidate statement: `readFirstItemBasenameCandidates(…, scope)`,
     `rowScopeFor(principal)`), so its refusal `resource.conflict` "more than N records of
     <section> may hold this file name" counts readable records only — counted over every record
     it told a confined caller whether more than N records outside its scope hold a guessed name.
  2. `import_files` match / match_freename: an out-of-scope record is no hit — the file reads
     `<file>: no target record matched`, exactly as a name that matches nothing. A global admin
     is unscoped, as before. A client-named `files_data[].section_id` is unchanged (proven
     writable per record; the id is the client's own input).
  3. Before the first copy or ingest of a matched file, EVERY target is asked: the record
     (scope), the media component (door triple) and every role write of the ddo_map
     (`authorizeRoleWrites`: section routing, membership, the caller record a caller-section role
     needs, the door triple) — and then the role VALUES of every target, judged by the save door
     itself in one transaction that is rolled back (`rehearseRoleWrites`: a form value the model
     refuses, e.g. a bare scalar for a number, used to be refused by the save AFTER target 1's
     ingest). Chosen over reordering the role saves before the ingest: the ingest is disk work plus
     its own audited persist that consumes the staged original, so it cannot share one transaction
     with the role saves; and over a copy of the save's checks, which would drift. The rehearsal
     leaves no value, no Time Machine row and no run. One refusal refuses the file: no media, no
     role value, no dd800, the staged upload kept. `setComponentsData` authorizes all its roles
     before the first save (every import path).
  5. `tool_config.ddo_map` longer than `requestStructureLimits().maxArray` (`SERVER_REQUEST_MAX_ARRAY`)
     is refused whole with `request.invalid_options` ("tool_config.ddo_map declares N entries; at
     most M are accepted"), before membership and before any file: the targets gate bounds the
     DISTINCT write targets only, so a map repeating one role N times cost N authorizations and N
     saves per file and per target.
  4. Consequence of 3 with PHP's routing kept: in `section_resource` match mode a
     `target_filename` ddo declared in the caller section writes the CALLER record (PHP
     set_components_data parity), so a list-level launch with such a map is now refused before
     any ingest ("no caller section_id was provided") instead of after the first.
- **Compatibility:** in-scope imports and reads are unchanged. A batch whose file matched one
  in-scope and one out-of-scope record now imports into the in-scope one (was: the whole file
  refused).
- **Gate reconciliation:** no parity fixture covers these tool actions (no re-harvest).
  `test/unit/action_scope_binding_native.test.ts` (match_freename leg FLIPPED: A's guess at B's
  record → `no target record matched`, identical to a miss, names no id; B in scope matches;
  relation-driven leg: wire `[]` for A / `[recordOfB]` for B, the loop names nothing, an
  unreadable source answers nothing, the in-scope twin matches),
  `test/unit/import_files_role_preflight_native.test.ts` (P1 list-level match_freename + a
  caller-section role → refused, no media, no run, upload kept; P2 two targets + a third-section
  role → neither target holds media, the caller keeps no filename; P3 control imports into both;
  R1 a refused second role leaves the first unwritten; R2 control; P4 two targets + a form value
  the number model refuses → neither target holds media, the caller keeps nothing, no run; P5
  control stores the value, every Time Machine row of the caller's roles carries the run; D1 a
  ddo_map of maxArray+1 entries → `request.invalid_options`, nothing written; D2 exactly the bound
  runs); `action_scope_binding_native` window leg (B's full window refused as before; A's window
  over the same name holds none of B's holders and is not refused);
  `tool_import_files_bounds_native` (the store narrowing, measured unscoped). Mutants red: matcher
  scope dropped (free-name, relation target, relation source), the loop's matchers unscoped,
  preflight dropped, preflight without role writes, role writes interleaved with their
  authorization, rehearsal dropped (P4), rehearsal committed (P5), window unscoped at the tool
  (window leg) and at the store (window leg), ddo_map bound dropped (D1), bound one short (D2).

# WC-2026-11-12-image-id-media-file-stem — a component_image's `properties.image_id` names its files again

- **Date:** 2026-11-12.
- **Decision:** RC-closure T1-10 / audit O06 (PHP parity port, `component_image::get_id`,
  frozen `class.component_image.php:158-219`; v6 `class.component_image.php:95-117`
  identical). DEC-12 gate: `test/unit/media_image_id_native.test.ts` (L1-L9, scratch TLD
  `zzmiid`); census widened: `test/unit/media_ingest_properties_native.test.ts` (the
  section-scoped `resolveMediaPathOptions` callers are scanned in `src/` AND `tools/`).
- Code: `src/core/media/path.ts` (`MediaPathOptions.fileIdOverride`, `mediaFileId`,
  `assertMediaFileStem`), `src/core/media/ontology_path.ts` (`resolveFileIdOverride`,
  record-scoped `resolveMediaPathOptions(…, sectionId, { record })`,
  `completeMediaPathOptions`, `recordFromColumns`, `flatItemsValue`),
  `src/core/media/svg_overlay.ts`, `src/core/media/file_ops.ts` (snapshot read through the
  resolver; never copy onto itself), `src/core/media/tool_support.ts`,
  `src/core/media/component_emit.ts`, `src/core/section/indexation_grid.ts`,
  `src/ai/rag/image_source.ts`, `src/core/identify/preview.ts`,
  `tools/tool_posterframe/server/index.ts`, and the six ingest callers'
  `original_normalized_name` (tool_upload, tool_import_files, tool_import_zotero,
  tool_numisdata_acquisition, tool_bibliography_acquisition, MCP media tool).

## Shape before (TS)

- Every file path was `{component}_{section}_{id}[_lang].{ext}`; only the indexation grid's
  cell URL read `image_id`. For rsc29 (Images, `image_id: rsc34` 'Filename') a PHP-era
  record whose files are `photo_2.*`: `base_svg_url` null (the edit view showed the
  placeholder), upload/regenerate wrote `rsc29_rsc170_N.*` beside the PHP files, a rescan
  found nothing (held SHRINK, or a dropped index with `--allow-shrink`), record delete left
  the stem files live, RAG/identify thumbs missing.
- `original_normalized_name` was always the identifier name.

## Shape after (TS) = PHP get_id case 2, with the divergences below

- A `component_image` declaring `image_id` whose sibling (lg-nolan first, else every item,
  joined ` | `, trimmed) is non-empty names EVERY file by that value — quality files,
  thumb, SVG envelope (`files_info[].file_path`, upload/regenerate results,
  `base_svg_url`, grid cell URL, `original_normalized_name`). NO lang suffix (PHP).
  Empty → the identifier, as before. Any other model's `image_id` is inert (PHP:
  image-only).
- `buildMediaIdentifier` keeps meaning the clone signature (PHP `get_identifier`):
  counter reconcile, the files_info FOREIGN check, log labels, av fragment/subtitles.

## Divergences from PHP (deliberate narrowings)

1. **Refused stems** (`media.invalid_identifier`, before any write): `.`/`..`, `/`, `\`,
   NUL / C0 controls / DEL, `"` `<` `>` (T0-10 attribute law); and a value the
   media-protection grammar (`MEDIA_FILENAME_GRAMMAR`) maps to ANOTHER record — it would
   be published with that record and is, by name, that record's file. Only a TIPO-shaped
   section token (letters then digits) names a record: `IMG_20230512_142233` or
   `inv_1987_23` (an all-digit token) is a plain stem (T1-10 review). A stem mapping to
   this record (its own identifier included) is accepted. PHP wrote any value. In the
   edit view a refused stem yields `base_svg_url: null`; in the indexation grid that ONE
   cell's value is `''` (logged typed, the grid still answers — T1-10 review); the tools
   refuse.
2. **Shared stems** (interim, owner decision T1-10 OD-1 open). Two records whose sibling
   values are equal (same component folder and bucket) address the SAME files, as in PHP —
   and that includes every duplicate of a stem-named record. The duplicate's copy throws
   `media.operation_failed` instead of copying a file onto itself → per-component `error`,
   verdict stage `copy`, the clone indexes the shared files (PHP copied onto itself).
   Delete and upload keep PHP behaviour until OD-1 rules: an upload to one record
   overwrites the shared master; deleting one record (the clone included) moves the
   shared files to `deleted/`, so the other record loses its media (recoverable from
   `deleted/`). No refusal is made for a stem another record already uses, nor across
   project scope.
3. **Deleted-version scan** (T1-10 review): restore and the time-machine deleted reads
   match `<stem>_deleted_<stamp>.<ext>` exactly (stamp `Y-m-d_Hi` or PHP's `Y-m-d_Gis`),
   not PHP's `glob("<id>_*")` prefix — a free-text stem `coin` must not take
   `coin_reverse`'s soft-deleted bytes.
4. **Not ported:** PHP case 1 (an `external_source` IRI's file name wins over image_id) —
   owner decision T1-10 OD-2. Renaming files when the sibling changes after upload is not
   done (PHP parity; owner decision T1-10 OD-3).

## Data already written

- PHP-era stem files are found again; no repair step.
- TS-era identifier-named files of an image_id record (uploaded before this entry) are NOT
  migrated (v7 TS beta: no TS-era data compat); a rescan of such a record sees them as
  not-built names (held SHRINK).

## Gate reconciliation

- No frozen fixture changes: the grid fixture path already honoured `image_id`
  (now through the writer's own `resolveFileIdOverride`); no re-harvest.
- `engineering/MEDIA_SPEC.md` (files_info sweep paragraph) amended: an `image_id` stem is
  built, only an unresolvable one is a held SHRINK.

## Addendum 2026-11-13 — shared stems refused, stem locked while files exist, duplicate clears (T1-10 OD-1 ruled c+b, OD-3 ruled c)

Owner rulings 2026-11-13 (T1 owner decisions C20, C22) close divergence 2 and
the OD-3 half of divergence 4. Code: `src/core/media/stem_rules.ts` (the rules),
`src/core/section_record/record_write.ts` §3i (every key write of an image_id SIBLING takes the
transaction path and is judged under the owner's row lock before its UPDATE; the atomic append
refuses such a key and `save_component.ts stemRuledInserts` routes it to the full-array
persist), `src/core/media/ingest/process_uploaded_file.ts` (the upload door),
`src/core/db/matrix.ts readOtherSectionIdsHoldingValue` (the ONE probe),
`src/core/section/record/duplicate_record.ts` step 1c + `file_ops.ts duplicateSectionMediaFiles`
(the clone's own options). Registry: `media.stem_in_use`, `media.stem_locked` (both `conflict`
409, public). Gate: `media_image_id_native` L8 (flipped), L12, L13.

**C20 (c) — a stem is UNIQUE in its section.** Saving an image_id sibling to a value whose
trimmed stem another record of the same section stores on that sibling is refused inside the
save's transaction, nothing written:

```
{ok:false, error:{code:'media.stem_in_use', status:409,
  message:"The file name 'photo_2' is already used by record rsc29/7 of this section: choose another one",
  details:{section_id:7}}}
```

The upload door asserts the same before the staged file is moved (a PHP-era pair that already
shares a stem — stored before this rule — is refused there; the staged file stays staged).
The probe is ONE containment `"<column>" @> '{"<sibling>":[{"value":"<stem>"}]}'` (the
per-column `jsonb_path_ops` GIN shape), BYTE-EXACT on the stored item value: a stored value that
differs only by surrounding whitespace resolves to the same stem (the resolver trims) but is NOT
matched — a PHP-era residue the D01-class repair step owns, not this rule. Re-saving a record's
own stem (padding included) is no "other record". Project scope is not consulted: uniqueness is
a section fact.

**C22 (c) — a non-empty stem is LOCKED while managed files exist under it.** Changing (or
clearing) an image_id sibling whose stored stem has any `managedFileSlots` file on disk — every
quality × managed extension of every component_image naming that sibling, under the record's
bucket — is refused inside the save's transaction:

```
{ok:false, error:{code:'media.stem_locked', status:409,
  message:"The file name 'photo_2' cannot be changed while media files exist under it (/image/original/0/photo_2.jpg, /image/1.5MB/0/photo_2.jpg): delete the media first, then rename",
  details:{files:'/image/original/0/photo_2.jpg, /image/1.5MB/0/photo_2.jpg'}}}
```

The stored stem is NOT re-asserted against the stem law here (a bad stored value has no files
and must stay replaceable). The remedy is the sentence: delete the media (the record's media
tools), then rename. PHP orphaned the files. Every chokepoint key entry is judged — a Time
Machine restore of the sibling to an older value while files exist under the current one is
refused too (the restore is a change of the stem like any other).

**C20 (b) — the DUPLICATE clears the clone's sibling.** The clone is inserted WITHOUT its
image_id sibling value(s) (its column key absent), so its files are copied under
`{component}_{section}_{clone}.{ext}` — the identifier — never onto the source's stem file;
the per-component `error`/verdict stage `copy` of divergence 2 is gone, and the clone's verdict
carries `clearedStemSibling: '<sibling tipo>'`. The interim copy-onto-itself refusal in
`file_ops.ts duplicateMediaFiles` is now an `internal.invariant` assertion (unreachable through
the engine's doors). A curator who wants the clone stem-named sets a NEW stem on it (unique by
C20 c) and uploads.

**Still PHP / unchanged:** delete keeps moving the record's OWN stem files to `deleted/` (no
other record can share them any more); divergence 4's OD-2 (`external_source` precedence) stays
deferred (C21).

No frozen fixture is affected; no re-harvest.

## Addendum 2026-11-14 — the stored sibling IS the stem; the identifier address is locked too; claims serialise (review of b294611060)

Three gaps of the 2026-11-13 addendum, found by review and closed the same day. No owner
ruling is touched — each is the ruled rule applied where it was not:

1. **The sibling is STORED TRIMMED (C20 c).** The probe is byte-exact on the stored item value
   while the stem is the TRIMMED value, so the engine itself could store `' photo_2'` on record 5
   (no holder of `'photo_2'`), then accept `'photo_2'` on record 7 (no holder of the exact byte):
   two records, one stem — the shared-files state C20 refuses. The write chokepoint now stores an
   image_id sibling's string items trimmed (`normalizeStemRuledItems`, record_write.ts §3i), so a
   stored value and the stem it names are the same bytes and the probe is exact for every value
   this engine writes. The save echo carries the stored (trimmed) value. A PHP-era padded residue
   stays what the addendum above says it is; the engine no longer adds to it.
2. **The IDENTIFIER address is locked (C22 c).** The lock ran only when the STORED stem was
   non-empty. Files uploaded while the sibling was empty are named `{component}_{section}_{id}`;
   setting a first stem re-addresses them exactly as a rename does, and left them orphaned under
   the identifier (the PHP behaviour the ruling closes). Now every change of the address the files
   have — stored stem OR identifier — is judged: `media.stem_locked`, the sentence for the
   identifier case reading `The file name cannot be set while media files exist under the record's
   identifier (<files>): delete the media first, then set the file name and upload again`.
3. **Claims serialise (C20 c).** The holder probe is a READ COMMITTED read over the other rows;
   two transactions claiming the same new stem on two records locked disjoint owner rows and both
   committed. Save and upload now take `pg_advisory_xact_lock(hashtext('claim:<section>:<sibling>:<stem>'))`
   (db/postgres.ts `acquireValueClaimLock`) before the probe, inside the write's transaction (the
   upload door opens one for the probe), so the second claimant waits for the first's COMMIT and
   sees the holder.

Gates: media_image_id_native L12 (padded holder refused — RED before), L13 (identifier files lock
the first stem — RED before). No frozen fixture is affected; no re-harvest.

## Addendum 2026-11-28 — `& # ? %` refused in the stem (RCD-17)

The stem is spelled raw in every media URL (`mediaUrlOf`, `defaultRasterUrl`, the client's
`DEDALO_MEDIA_URL + file_path`) and in the SVG envelope's `xlink:href`. Four characters the law
admitted changed what it MEANT there: `#` and `?` end the URL path (the browser asked for
`R` of `R#1.jpg`), `%` starts a percent escape (`a%20b.jpg` addressed `a b.jpg`, `50%_off` → 400)
and `&` starts an XML entity (`R&D_1` → envelope not well-formed, edit view parser error).

- **Shape after:** `NOT_A_FILE_STEM` (src/core/media/path.ts) also refuses `&`, `#`, `?`, `%`.
  Same answer as every other refused stem: `media.invalid_identifier` (sentence lists the
  characters) at upload / tools before any write; `base_svg_url: null` in the edit view; that ONE
  grid cell `''`. One law, no per-producer escaping: the value is a file name a curator types.
- **Data already written:** a PHP-era stem carrying one of the four is now refused like a `"` one;
  its files stay on disk under the old name (never moved, never deleted). The stem lock treats
  such a stored value as no file name (`isMediaFileStemName`), so the curator can replace it
  without first deleting media; the old files are then orphans to re-upload, as before for `"<>`.
  **Superseded the same day** (addendum *legacy stems lock their files* below): the lock sees them.
- **Not changed:** the sibling's own SAVE still admits any value (the refusal is at the media
  doors, as for the original set).
- **Gate:** media_image_id_native L14 — every printable-ASCII stem the law admits must give an
  unsplit, round-tripping URL and a well-formed envelope href (outcome, not spellings); RED before
  on exactly `a#b a%b a&b a?b`. L9 upload/resolve refusal extended (`R&D_1`, `inv#3`). No frozen
  fixture is affected.

## Addendum 2026-11-28 — the `additional_path` folder obeys the same URL law (RCD-17 review)

The stem law alone was NOT the whole fix: the record's `additional_path` folder is spelled raw in
the same URLs and the same `xlink:href` (`relativePath` → `mediaUrlOf` / `defaultRasterUrl`), and
`normalizeAdditionalPath` refused only `" < >` (+ NUL, `.`/`..` segments). `R&D` → envelope not
well-formed; `box#2`, `q?x` → URL cut at the folder; `50%` → mis-decode / 400; `a\b` → the browser
asks for `a/b`; a tab / CR / LF is dropped by the URL parser.

- **Shape after:** `normalizeAdditionalPath` (src/core/media/ontology_path.ts) also refuses
  `& # ? % \` and every C0 control / DEL — the stem's character law bar the interior `/`
  (multi-segment folders stay). Same answer as before for `"`: `media.invalid_identifier`, the
  sentence names the set.
- **Data already written:** files under such a folder stay on disk, unmoved; the media doors now
  refuse the record until the folder value is changed, as for a `"` folder.
- **Not changed:** the indexation grid resolves its bucket itself (`indexation_grid.ts
  mediaCellUrl`) and does not apply this law (nor the earlier `" < >`) — recorded as open, owned
  by the section lane.
- **Gate:** media_image_id_native L14 — every ASCII `additional_path` folder the law admits must
  give an unsplit, round-tripping URL and a well-formed href (outcome); RED before on
  `a#b a%b a&b a?b a\b` + tab/LF/CR. No frozen fixture is affected.

## Addendum 2026-11-28 — the stem is unique at its MEDIA ADDRESS too, not only in its section (RCD-37)

C20 (c) judged "a stem is UNIQUE in its section" and "uniqueness is a section fact". But the file a
stem names is `folder + initial_media_path + /<quality> + bucket + /<stem>.<ext>`: the path carries
no section. A virtual section and its real section (one component_image, one sibling, one folder —
`rsc170` → `rsc2`, `rsc29` / `rsc34`), or two unrelated sections whose images share a folder (no
`initial_media_path` on either), could each hold `inv001` in bucket 0, and an upload to one moved
the other's master to `deleted/` and replaced it — the shared-files state C20 refuses. The ruled
answer (c, refuse) applied at the scope where the files actually collide; the section rule itself is
unchanged (bucket-agnostic, as ruled).

- **Shape after:** besides the section probe, the save of an image_id sibling and the upload door
  refuse a stem another record of ANY section names a file with at the same ADDRESS — the
  quality-free directory `folder + initial_media_path + bucket` (bucket = the record's
  `additional_path` folder, else its `max_items_folder` bucket: buildMediaLocation's own rule, so
  two records collide here iff their files do). The owner's own record under ANOTHER sibling counts
  (two images of one record at one address). Same code, a new sentence naming the holder's section:

  ```
  {ok:false, error:{code:'media.stem_in_use', status:409,
    message:"The file name 'inv001' is already used by record rsc170/5, whose media files share this folder: choose another one",
    details:{section_id:5}}}
  ```

  The same-section sentence is unchanged. The thrown error also carries `details.section_tipo`
  (both cases); it reaches the wire once the registry lists it (`details_keys`, together with the
  label `error_media_stem_in_use`, whose `${section_id} of this section` reads wrong for a holder
  of another section) — reported to the errors/labels owner, not changed here.
- **Peers:** every (section, sibling, image) of the installation whose image declares `image_id`:
  the home sections of the `image_id` nodes and every section whose real section is one of them,
  through the stem rules' own census (`imageIdSiblingsOf`); cached per ontology generation
  (`src/core/media/stem_address.ts`). One containment probe per peer (section, sibling) —
  `readOtherSectionIdsHoldingValue` with no excepted id — then the holder's address is computed and
  compared. A holder whose stored `additional_path` the path law refuses addresses no file and is no
  holder.
- **Claims serialise across sections:** besides the section claim lock, the claim takes
  `pg_advisory_xact_lock(hashtext('claim:media:<address>:<stem>'))` for every address the stem would
  name, sorted (one order for every claimant), before either probe.
- **The bucket write is ruled too (review 2026-11-28):** the bucket is part of the address, so a
  write of an image_id image's `additional_path` sibling (`imageIdBucketSiblingsOf`) is judged like
  a stem write: when its folder changes, the record's stem (the one the same write stores, else the
  stored one) is claimed at the address the NEW folder names (address locks + address probe, only
  the images whose folder moved; the section rule is bucket-agnostic and not re-run; an empty stem
  names the identifier and cannot collide). A write changing the stem AND the folder is judged at
  the new folder (`pendingBuckets`), never the stored row's. The bucket key takes the stem-ruled
  full-array persist (no atomic append). Same refusal (`media.stem_in_use`).
- **Every holder is read (review 2026-11-28):** the per-peer holder census is keyset-paged to the
  end (`readOtherSectionIdsHoldingValue` `afterSectionId`), never a capped first page.
- **Typed path law (review 2026-11-28):** every `normalizeAdditionalPath` refusal (`.`/`..` segment,
  NUL) is `media.invalid_identifier` (was an untyped 500 for those two); a holder whose stored
  bucket is refused is no holder.
- **Not changed:** different `initial_media_path` or a different bucket are different addresses and
  stay free; C22 (lock) and C20 (b) (duplicate clears) as before. Delete still moves the record's own
  stem files: for a PHP-era cross-section pair that already shares a stem those are the shared files,
  as before — the rule stops new pairs and refuses an upload to either record of an existing one.
- **Data already written:** a PHP-era pair sharing an address keeps its files and its values (never
  moved, never rewritten); an upload to either record is refused before the staged file moves.
- **Gate:** `test/unit/media_stem_address_native.test.ts` — A6 named folder (another free, same
  refused, named '0' vs numbered), A7 bucket move refused/control + same-write stem+bucket judged at
  the new folder (both ways), A8 '..'-bucket holder is no holder, A9 holder past page 1 found;
  red before A7/A8/A9, mutations red (named arm dropped, moved-bucket claim dropped, pending bucket
  dropped, bucket census dropped, untyped '..', one page). Earlier legs: real ↔ virtual (both directions),
  unrelated section sharing the folder, sentence, controls (another `initial_media_path`, another
  bucket), concurrent claims (exactly one commits), PHP-era pair upload refused with the holder's
  master byte-identical. RED before on every refusal leg; mutations red (no address check, no address
  lock, bucket or initial path dropped from the address, virtual sections dropped from the peers,
  address comparison dropped). No frozen fixture is affected; no re-harvest.

## Addendum 2026-11-28 — the follow-up is closed: `details.section_tipo` reaches the wire, the label names the holder's section (RCD-37 residual)

The examples above (`details:{section_id:7}`, `details:{section_id:5}`) and the "reported to the
errors/labels owner, not changed here" note are superseded. The registry now lists
`details_keys: ['section_tipo', 'section_id']`, so both refusals carry
`details:{section_tipo:'rsc29', section_id:7}` / `details:{section_tipo:'rsc170', section_id:5}`;
the label `error_media_stem_in_use` reads "already used by record ${section_tipo}/${section_id}"
(no "of this section", false for a cross-section holder). The `message` sentences are unchanged.
Entry of record: WC-2026-11-28-media-stem-in-use-holder-section (gate
`media_stem_in_use_wire_native`).

## Addendum 2026-11-28 — legacy stems lock their files (RCD-17 residual)

The RCD-17 addendum's "the stem lock treats such a stored value as no file name" is superseded.
That exemption let a curator replace a pre-RCD-17 stem (`R&D_1`, `inv#3`, a PHP-era `"`) while its
masters sat on disk under it: the save committed, nothing listed the record, and the masters were
orphaned with no trace short of a filesystem diff — the PHP behaviour C22 (c) was ruled to close.

- **Shape after:** C22 judges a stored stem by its FILES alone. Only a value that is no single path
  segment (`''`, `.`, `..`, `/`, NUL — `path.ts isStoredStemSegment`) names no file and stays
  replaceable; any other stored value — one the stem law now refuses, or one naming another
  record's files under the media-protection grammar — is probed on disk through
  `buildStoredStemLocation` (no stem law, still confined to the media root). Files present →
  `media.stem_locked`, status 409, `details.files`, with a remedy sentence for that case (the
  record's media doors refuse the name, so "delete the media first" is no remedy):

  ```
  {ok:false, error:{code:'media.stem_locked', status:409,
    message:"The file name 'R&D_1' is no longer a valid file name and media files exist under it (/image/original/0/R&D_1.jpg): rename those files to the new file name on the media server, then set it",
    details:{files:'/image/original/0/R&D_1.jpg'}}}
  ```
- **Also fixed:** a stored stem naming another record's files (`x_test3_5`) made the lock itself
  throw `media.invalid_identifier` (the record-form builder re-asserted it) — the value could not be
  replaced even with no files under it. It is now judged by its files like any other.
- **Not changed:** the sibling's save admits any value; a valid stem's sentence and remedy; the
  identifier case. No census of affected records exists yet (owner question, see the residual's
  report): the refusal is the per-record detection.
- **Gate:** media_image_id_native L13 (legacy `& # ? %` stems lock a planted master, sentence, the
  on-disk rename remedy saves; grammar-named / non-segment stored stems with no files rename) and L9
  (`isStoredStemSegment` / `buildStoredStemLocation`, pure). RED before on both L13 legs; mutations
  red (legacy exemption restored, record-form builder, legacy sentence dropped, `/` admitted as a
  segment, stored-stem builder reading `fileIdOverride`). No frozen fixture is affected.

## Addendum 2026-11-28 — a named record's own files are its files (RCD-17 residual follow-up)

The previous addendum's "judged by its files like any other" read a grammar-named stored stem's
files as the OWNER's even when the record the stem names addresses them itself. Record 7 storing
`<image>_<section>_5` (pre-grammar), record 5 with an empty sibling and an upload, same bucket:
record 7's rename answered `media.stem_locked` with "rename those files to the new file name on
the media server" — record 5's masters — and record 7 stayed locked while record 5 had media.

- **Shape after:** `stem_rules.ts filesUnderStem` drops every file the stem's NAMED record
  (`path.ts stemRecord`, the media-protection grammar) addresses for the same image through its
  own record form (`resolveMediaPathOptions` with its section_id: its stem + bucket). Those files
  are that record's for every other door and for the web server's marker; they neither lock the
  owner nor appear in its remedy. A file the named record does NOT address (it names its files by
  a stem of its own, another bucket, the record is gone, or its own stored stem is refused) is the
  owner's legacy master and still locks with the rename sentence.
- **Not changed:** the envelope, the sentences, the legacy `& # ? %` case, the identifier case.
- **Gate:** media_image_id_native L13 "a stored stem naming ANOTHER record whose files those ARE":
  owner renames, named record's file untouched; control — once the named record sets its own stem
  the same file locks the owner again. RED before (stem_locked); mutations red (named-record
  exclusion dropped, named record's address built without its own stem).

## Addendum 2026-12-13 — the whole-record write and the birth are ruled too (RCY-061)

"Every chokepoint key entry is judged" was true of the KEY entries only. The two
whole-column entries wrote the sibling unruled: `persistRecordColumns` (the Time Machine
section restore) and `persistRecordBirth` / the absent-row branch of `persistRecordColumns`
(the undelete). So an undelete could write a stem another live record had taken since (two
live records sharing files), and a section restore could change a stem while files existed
under it (orphaning them).

Both now judge §3i (`record_write.ts columnStemRuledKeys` → `assertImageIdStemRules`): every
image_id sibling and bucket sibling whose COLUMN the write carries is ruled — a sibling key
absent from a carried column is written empty, so it is ruled as empty (C22 on a dropped
stem). The whole-record write judges under its row lock; the birth judges BEFORE its insert,
while the address holds no row (a judge after it would read the born value as stored).
Refusals are the existing ones: `media.stem_in_use` (C20 / the address claim),
`media.stem_locked` (C22), nothing written. The stored form is trimmed as on the key path.

Not changed here (hand-off to the media lane, RCY-061 c): the undelete's FILE half
(`file_ops.ts restoreDeletedSectionMediaFiles`) still takes the newest `deleted/` version BY
STEM, so a stem reused by another record and deleted after this one can hand its bytes back.

Gate: `test/unit/stem_rules_whole_record_native.test.ts`.

## Addendum 2026-12-17 — stems compared under the media volume's equality (RCZ-039)

- **Shape before:** the C20 (c) holder probe, the RCD-37 address probe, their claim locks and
  `stemRecord` compared the stored spelling byte-exact: `MI-001` on record A and `mi-001` on
  record B both saved — one file on an APFS / SMB / Docker Desktop media volume, so B's upload
  replaced A's master.
- **Shape after:** every comparison folds (`foldStem`, and the same fold in SQL —
  `src/core/concepts/file_name_fold.ts`: decomposed + Unicode case folding since 2026-12-23, RDA-640,
  so `ΣΑΣ`/`σας` and `STRASSE`/`straße` are one name; before, NFC + lower case — in `readOtherSectionIdsHoldingValue(…, foldCase)`). The case
  variant answers `media.stem_in_use` naming the holder; an upper-case spelling of another
  record's identifier answers `media.invalid_identifier`. The stored value keeps its spelling.
  The folded probe runs once per claim: a curator's save makes one, a CSV import or an archive
  restore one per record written. Since 2026-12-23 (RDA-175, owner decision) the GIN index
  `<table>_name_fold_idx` answers it (online migration `0023`, which replaces the index of `0022`; a name past 63 characters still
  reads the section's rows). No answer changed.
  Postgres `lower()` follows the database ctype, and under `C` folds ASCII only; since 2026-12-23
  the probe names its collation (`pg_c_utf8`), so it answers the same on every database (RDA-187).
- **Gate reconciliation:** no parity fixture. `media_image_id_native` L12 RCZ-039 (case + NFD
  variants), `media_stem_address_native` A2 RCZ-039, `media_stem_law_native` RCZ-039 — each red
  with the fold reverted. The index: `media_name_index_native` (EXPLAIN of the real statement).

## Addendum 2026-12-17 — a record deletion names its owner; the undelete takes its own version only (RCZ-015)

- **Before:** a record deletion moved each file to `<stem>_deleted_<stamp>.<ext>`, and the
  undelete (`restoreDeletedSectionMediaFiles`, the TM section restore and the bulk revert) took
  the NEWEST version of the stem. Two records that held one `image_id` stem at different times
  (the first deleted, the stem freed, the second given it, then deleted too) left two versions,
  and the undelete of the FIRST restored the SECOND record's bytes.
- **After:** every retirement's name carries the owner RECORD — section_tipo AND section_id,
  because a section_id alone is per section and two sections can share a type folder (the
  cross-section address rule, addendum 2026-11-28):
  `<stem>_deleted_<stamp>_<k><section_tipo>_<section_id>[-n].<ext>` (PHP: `<id>_deleted_<Y-m-d_Hi>.<ext>`).
  `<k>` = `r` for the record's own deletion, `f` for a FILE-level retirement (a deleted quality
  or version, a retired stale twin, thumb, overlay, posterframe — `moveToDeleted`'s `owner` is
  required), so an untagged name means an older deletion or an overwrite backup. The
  undelete of record T/N decides by the NEWEST entry of the record's own history (its `_rT_N`
  and `_fT_N` versions, plus the untagged ones for an identifier stem): `_r` or untagged → taken;
  `_f` → nothing, the record outlived that file and an older backup or deletion behind it stays
  deleted too (an undelete never brings back a deleted quality or a stale twin). For an
  `image_id` stem the untagged ones are not its history: one is never taken, and when it is
  NEWER than everything of the record's own and nothing was taken, the restore reports "not
  restored … restore it by hand" in its `errors` (the TM surfaces it as the `tool.media_not_restored` notice), and the file
  stays in `deleted/` (one line per component and extension). Overwrite backups
  (`renameOldFiles`) stay untagged. The `_s<section_id>` tag of the first cut of this addendum
  (same day, never released) is not read: TS-era data before 7.0.0 carries no compatibility.
- **Data already written:** untagged versions of identifier stems restore as before; untagged
  versions of `image_id` stems are recovered by hand.
- **Gate reconciliation:** no parity fixture. `media_image_id_native` L7b (two holders, both
  deleted: each undelete takes its own bytes; another section's newer version with the same
  section_id is not taken; a file-level retirement is tagged `_f` and stays retired, nothing
  reported; the newest of an identifier stem's history decides (`_r` < backup < `_f` → nothing
  restored; a newer `_r` → taken); census: every `moveToDeleted` call outside the overwrite
  backup names an owner, and only removeSectionMediaFiles lays `_r` (fail-closed: any other
  `ofRecordDeletion` spelling or a spread is red); an image_id stem reports "not restored" only
  when an untagged version is NEWER than the record's own (both orders built); one minute's
  retirements of a stem (backup, `_f`, `_r`, driven through moveToDeleted with mtimes against
  event order) restore by event order, and a same-day earlier `_r` never beats a later `_f`;
  an untagged shared-stem version is refused, nothing moves) and L10;
  `media_lifecycle_native` pins the tagged names. Mutants (newest-any, legacy-always,
  legacy-never, no tag, no report, no section_tipo compare, file-level untagged, kind
  ignored, report on any untagged, report only without own history, per-tag `-n` ladder)
  red. Same-minute rule: the stamp has minute resolution, so the `-n` suffix orders a minute's
  retirements — ONE ladder per stem × stamp across every tag (`nextStampSuffix`), so
  (date, time, n) is event order.

## Addendum 2026-12-23 — the folder is compared as the file system compares it (RDA-597)

- **Before:** the media-address rule (addendum 2026-11-28) folded the stem but compared the folder as
  spelled. `a//b` and `a/b` are one folder everywhere, and `Fotos` / `fotos` (or an NFC and an NFD
  spelling) are one on a case-insensitive volume, so two records of two sections could hold one stem
  at one address and an upload to one replaced the other's master.
- **After:** `additional_path` and `initial_media_path` lose their empty segments
  (`withoutEmptySegments`: same folder, one spelling), so a path built from `a//b` now reads `a/b`;
  the address is compared and locked folded (`foldStem`). The second claim answers
  `media.stem_in_use`. Stored values are not rewritten.
- **Data already written:** two records that already share one address keep their values; the next
  save of the stem or of the folder on either one, or an upload to it, is refused.
- **Gate:** `media_stem_address_native` A6 (RDA-597), `media_ingest_properties_native`.

## Addendum 2026-12-24 — the claim locks are two-integer keys

The two claim locks quoted above in their one-argument form are taken as
`pg_advisory_xact_lock(17580010, hashtext('claim:…'))` since SEC7-098 (`src/core/db/locks.ts`
`acquireValueClaimLock`); the text inside `hashtext` is the same. PostgreSQL keeps the two forms
apart: a session that takes the one-argument key does not wait for the engine.

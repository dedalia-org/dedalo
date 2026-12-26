# The Dédalo archive format

**What this is.** The definition of the ONE complete, self-describing extraction of a Dédalo
section set — the artifact `src/core/archive/extract.ts` writes, `src/core/archive/restore.ts`
reconstructs, and `scripts/archive.ts` drives (`extract` / `verify` / `restore`). Built for the
preservation question the 2026-08-26 audit asked (P1-10; DATA-10, DATA-11, DATA-13): from this
artifact alone, a section's records, structure and media can be rebuilt in a database that never
held them, and read by a person with no copy of this codebase. Gates:
`test/unit/raw_roundtrip_native.test.ts` (the reconstruction test, byte-equal over every registry
model) and `test/unit/conform_locator_existence_native.test.ts` (every stored address accounted
for; a restore refuses what does not resolve).

**What it is not.** Not an interchange standard (no LIDO/METS/CIDOC/OAI serializer — a deliberate
scoping, see the audit row), not `tool_export`'s `dedalo_raw` CSV (a human-input door that conforms
cells on the way back and carries no bytes), not a `pg_dump` (complete, but a Postgres container).

## Layout

An archive is a **directory**. Transport is the operator's (`tar`); a container would be one
more thing a reader has to open.

```
<archive>/
  manifest.json              identity + census + digests (written LAST)
  ontology.json              { subtree: DdOntologyRow[], referenced: DdOntologyRow[] }
  records/<section_tipo>.ndjson   one JSON object per line, one line per record
  media/<root-relative path>      byte copies of the media files the records own
```

**Owner-only on disk** (RCZ-231): every directory is created `0700` and every file `0600`, each
exclusively (`wx` / `COPYFILE_EXCL`; a media copy is `chmod`ed, a copy taking its source's mode) —
the backup door's posture (`area_maintenance/backup.ts`). The records carry every column verbatim:
an archive of the Users section holds password hashes and recovery addresses, one of a
tool-configuration section the secrets kept there. Keep the posture through transport (`tar -p`,
an owner-only destination). Gate: `raw_roundtrip_native` RCZ-231.

## manifest.json

| key | meaning |
|---|---|
| `format` / `format_version` | `dedalo-archive` / `1`. A reader refuses any other. |
| `created_at`, `engine_version` | ISO instant; the **data version** of the engine that wrote it (`DEDALO_DATA_VERSION`, `src/core/update/version.ts`): three numbers, such as `7.0.0`. It is not the release: every prerelease, developer build and code-only patch over the same data version writes the same value. |
| `engine_release` | OPTIONAL. The release that wrote it, such as `7.0.0-beta.10` (`DEDALO_ENGINE_VERSION`, `src/core/update/build_stamp.ts`). For the reader only: no check depends on it. An archive without it reads the same, a value that is not a release name is read as absent, and a reader older than the key ignores it, so `format_version` stays `1`. |
| `ontology.file`, `.sha256` | the ontology file and the digest of its bytes. |
| `ontology.digest` | sha256 over the **canonical JSON** (keys sorted at every depth, no whitespace) of the `subtree` rows sorted by `tipo` — the identity of the structure, independent of serializer. |
| `ontology.subtree_count`, `.referenced_count` | row counts. |
| `sections[]` | `{section_tipo, real_section_tipo, matrix_table, record_count, file, sha256}` per archived section. `matrix_table` is the SOURCE's; a restore resolves the destination's own. `real_section_tipo` is the REAL section of a VIRTUAL one (a thesaurus hierarchy, an alias — the section whose `relations` name a node of model `section`), `null` for a real section: the records' column keys are the real section's component tipos. |
| `media.file_count`, `media.files[]` | `{path, sha256, bytes, section_tipo, section_id}`; `path` is media-root-relative with a leading slash (the `files_info.file_path` shape). |
| `references.internal` | how many stored locators point at an archived record. |
| `references.external[]` | `{section_tipo, section_id, exists_in_source, holders}` — every distinct address stored by an archived record whose target is NOT in the set. |
| `not_archived[]` | what the format deliberately leaves out (below). |

## ontology.json

`subtree`: the `dd_ontology` rows of every archived section and its recursive children (the
resolver's DEFINITIONS walk, `getSectionDefinitionTipos` — it does not cross into a nested section,
and, NOT being a section walk, it keeps a `box elements` container, a `component_semantic_node` or an
area with its subtree: a value stored under such a key stays in the record and is archived raw, so
its definition must travel too — WC-2026-11-22-section-containment-law) — and, for a
VIRTUAL section, the rows of its REAL section and ITS recursive children as well (`getSectionRealTipo`,
the one law every child-by-model lookup follows): a virtual section's own children are list and
exclusion decorations, its records store under the real section's component tipos, so without the
real subtree not one column key of its records would be defined in the artifact. Every column: `tipo`,
`parent`, `term`, `model`, `order_number`, `relations`, `tld`, `properties`, `model_tipo`,
`is_model`, `is_translatable`, `is_main`, `propiedades`. These are RESTORED.

Honest limit, stated: ontology rows travel PARSED (nested JSON, not the jsonb canonical text the
records files use) and are re-bound through `upsertDdOntologyNode`'s serializer, so their identity
is STRUCTURAL — the digest and the conflict check are over canonical JSON (keys sorted, no
whitespace) — not byte identity. A numeric literal such as `1.10` inside `properties` or `term`
would come back as `1.1`. Definitions are structural data; the byte-lossless guarantee is made for
the record columns, where it matters, and is what the reconstruction gate asserts.

`referenced`: rows the subtree names but does not contain — the model node (`model_tipo`) of every
archived node, the relation targets of every section node (its `matrix_table` node among them),
and the section node of every external locator target. Context for the reader; NOT restored.

## records/<section_tipo>.ndjson

```json
{"section_id": 1, "columns": {"data": "{\"section_id\": 1, …}", "relation": "{…}", "string": null, …}}
```

Every line carries **all eleven** jsonb columns of the matrix row — `data`, `relation`, `string`,
`date`, `iri`, `geo`, `number`, `media`, `misc`, `relation_search`, `meta` — each as the **Postgres
canonical text** of the jsonb value (a JSON document in a string), or `null` for SQL NULL.

Why text and not nested JSON: the canonical text is the one lossless representation the engine has
of a stored column. It keeps `1.10` a numeric (a parse/stringify hop makes it `1.1`), keeps
canonical key order and spacing, and re-binds byte-identical through `$n::text::jsonb`. A reader
without this codebase parses each string once. The gate plants a `1.10` and asserts it survives.

A line ends at `\n` and nowhere else: U+2028 and U+2029 stand raw inside a value, so a reader that
also ends lines there (node:readline does) cuts the record in two (RDA-867).

Lines are sorted by `section_id`. Nothing is conformed, unwrapped, renumbered or re-shaped: the
`id` of every item, every `files_info` manifest, every locator travels as stored.

## media/

For each archived record with a `media` column, every file the record OWNS as the engine's own path
grammar resolves it (`file_ops.ts recordMediaPaths`, the list a record deletion walks) — every
quality × managed extension of each media component, the posterframe, and the SVG envelope of an
image, which holds the drawing layers a curator made over it — copied to
`media/<root-relative path>`. `files_info` is NOT consulted (it is a cache;
an archive built from a stale cache would have holes). Each file's sha256 and size are in the
manifest. One file may have several owners — records migrated with one image_id file name
(WC-2026-11-12) address the same files: it is copied once and `media.files[]` holds one entry per
owner, all with that `path` and `sha256`, so `file_count` counts entries. A restore treats the path
as one file (RDA-900; whether both records may be restored is the stem rule's, 8 below).

The envelope travels byte for byte, with the URL of the raster it embeds: where the destination
serves its media under another path, or the archive was written before 2026-12-23 (without
envelopes), a **Regenerate** of the component (`tool_update_cache`, `tool_media_versions`)
corrects the URL or builds a plain envelope. An engine older than that date refuses an
archive that carries an envelope, as it refuses any path its own grammar does not derive.

## Not archived (stated in the manifest)

- `matrix_time_machine` history — state is archived, history is not.
- media `deleted/` versions — the same rule.
- `component_av` subtitles files — not a quality slot of any media type.
- per-installation counters — a restore raises them from the ids it writes.

## Restore semantics

Everything checkable is checked BEFORE a write, and a refusal names what it found:

1. **Identity**: manifest shape and version; sha256 of every named file; the ontology digest;
   **self-description** — every archived section's node, and its `real_section_tipo` node when it
   is virtual, is a row of `ontology.subtree` (an artifact that cannot be read without a copy of the
   source ontology is refused as invalid, by `verify` too, before anything is written).
2. **Ontology**: a subtree node absent here is inserted; present and equal (canonical JSON) is
   left alone; present and DIFFERENT is refused unless `--on-ontology-conflict overwrite`.
3. **Records**: a `(section_tipo, section_id)` the destination already holds is refused unless
   `--on-existing-record overwrite` (its columns are replaced; the row keeps its history, and the replaced
   row is recorded in it first, whole — `archive_structural_sections_native` O1; an
   item-id counter in `meta` that the archive holds lower keeps the live value).
4. **Locators** (DATA-11): every address stored by an archived record must resolve — to an archived
   record, or to a record the destination holds NOW. Neither → refused, unless
   `--allow-external`, in which case the dangling addresses are written AS STORED and reported.
   Honest limit: for an address outside the set the restore proves EXISTENCE, not identity —
   `section_id` is a per-installation counter, so `x/7` here may be a different record than `x/7`
   was in the source. Archive the target sections together and the question does not arise.
5. **Media**: a target file that exists with the same bytes is skipped; with different bytes it is
   refused unless `--on-existing-media overwrite`.
6. **Media ownership** (RCX-185 — a manifest is untrusted input, so is its media list): a
   `media.files[].path` at the media root or through a dot segment (the `.publication/`
   access-control marker store, `.htaccess`, the generated nginx rule files, the test-media
   marker), or naming an owner `(section_tipo, section_id)` that is not an archived record, is
   refused at plan time. Every remaining path must be one the engine's media grammar derives for
   its owner (`deriveSectionMediaPaths` over the archived record's own media column, every quality
   × extension + the posterframe, against the destination's ontology) — checked right after the
   ontology commit (the grammar needs the nodes, which may arrive with the archive) and before any
   row or file is written. No override.
7. **Structural sections, by the TABLE each resolves to** (never a tipo list — a virtual of users
   stores accounts too): a section stored in `matrix_users` / `matrix_profiles` (accounts, grants)
   is refused unless the operator names it (`--security-sections dd128,dd234`; `securitySections`)
   — an account or a grant is never a side effect of moving records; a section stored in a LOG
   table (`matrix_activity`, `matrix_activity_diffusion`, every own-sequence table) or in the
   ontology SOURCE tables (`matrix_ontology`, `matrix_ontology_main`: `<tld>0` such as `rsc0`, `ontology35`,
   the tld registry) is refused with no override — an audit trail is never rewritten from an
   archive, and ontology arrives through its own install / update door. Judged at plan time for
   every section the destination resolves, and again after the ontology commit for every section
   (a section node the archive brings resolves only then) — before any row is written.
   A section stored in `matrix_tools` (the tools registry `dd1324`, the per-install tool
   configuration `dd996`) is SKIPPED — never written, whoever restores, whatever consent (owner
   ruling 2026-12-13): the registry derives from the tools installed on the destination and the
   configuration is the destination's own. A skip, not a refusal: the rest restores, its media is
   not copied, its records are not internal locator targets, and the outcome's `skipped[]` names
   each one (`section_tipo`, `table`, `records`, `reason`). The skip set is asked again after the
   ontology commit; a different answer refuses before any row (`SKIPPED_TABLES`,
   WC-2026-12-13-archive-restore-skips-tools-registry). A restored record's locator INTO a skipped
   section (a profile's tool grant, `dd1067` → `dd1324`) names the archive installation's id and is
   never written by it — judged by the TARGET's table in the destination, whether or not the archive
   carries that section (RCZ-067): it is re-pointed to this installation's record of the same
   identity (a registry record is its tool name, `dd1326`), else dropped. A targeted section WITH an
   identity that the archive does NOT carry (profiles archived without `dd1324`) cannot be re-pointed
   — its archived ids name nothing — and is refused at plan time (`archive.refused`, nothing written:
   extract it with the records); one without an identity (`dd996`) drops. Such a target is asked
   again after the ontology commit with the skip set; `skipped_references` counts both
   (`remapped`, `dropped`) and LISTS every dropped target once (`dropped_targets[]`: archived
   `section_tipo`/`section_id` (a record address, or null when the locator names none), its archived `name`, `locators`, `first_holder`; one log line
   each), at most `DROPPED_TARGETS_LISTED` targets — a drop past that is counted in
   `dropped_unlisted`, never silent — `src/core/archive/skipped_references.ts`.
8. **Every row passes the image_id stem rules** (record_write §3i — `media.stem_in_use`: a stem
   another live record of the section holds, or another record's address; `media.stem_locked`: a
   stem changed while files exist under it), judged against the destination under the row's lock,
   inside the row's transaction: a refusal rolls back that transaction's rows and copies no file
   (rows of earlier transactions stay — see *Transactions and resume* below). An archived record
   cannot claim a live record's media address (the ownership check of 6 derives paths from this
   very stem).

Then: the ontology subtree is written (one transaction, under the projection lock of every tld it
writes — ordered against rebuild, teardown and the per-record and lifecycle doors). Under that lock,
before its first write, it REFUSES (`archive.refused`, nothing written) a write into a tld whose
nodes this installation derives from source records (`<tld>0` holds records here): the archive
carries rows, not their sources, so such a row would be an orphan or a clobbered node the tld's next
rebuild removes or reverts. Remedy: install or update that ontology so it defines the nodes, then
restore (they are found unchanged, or named as a conflict). A tld with no source records here
restores as before (gate: `archive_restore_projection_native`). Then the rows are written (in the
transactions described below — `insertMatrixRecordIfAbsent`, which raises the section counter, then the eleven columns bound
verbatim through `updateMatrixRecord{rawTextPassthrough}`), one whole-record Time Machine row per
record is stamped (an overwritten record gets two: the row it replaced, then the restored one) (`tipo = section_tipo`, `lg-nolan`, the delete door's shape — the restore is
visible in history without pretending to be a per-component save), and the media files are copied
through the media-root chokepoint (so the test-media guard and the traversal gate apply) — each to a
temp sibling (the media tree's temp rule, `media/atomic.ts writeAtomically`), fsynced and renamed
over its target, the changed directories fsynced before the resume marker goes (RCZ-212): a copy
that stops part-way (ENOSPC, a kill) leaves the old bytes or none, never a torn file served as the
record's media, so the SAME restore re-run copies it (absent) or finds it unchanged — no
`--on-existing-media overwrite` needed. Gate: `raw_roundtrip_native` RCZ-212. Ontology
before rows is load-bearing: resolver caches serve committed state, so a section node written in
the same transaction as its rows would resolve to no table. The ontology commit is re-runnable.

**Streaming.** No file of the archive is read whole: every records file is read a line at a time
(`manifest.ts archiveRecordLines` — the verify pass, the locator census, the media ownership check
and the write each stream it), and every digest is computed in 1 MiB steps. What a restore keeps
across passes is the archived ids (one number per record), the distinct addresses outside the
archive, and the manifest's own lists. The extraction writes and hashes each records file a batch
at a time and copies each record's media in its batch.

**Transactions and resume** (RCX-182, owner ruling 2026-12-10 (b); RCY-308). An ordinary section
commits every 500 rows (`RESTORE_CHUNK_ROWS`); a section stored in `matrix_users` /
`matrix_profiles` commits whole, in one transaction (the Users username rule is judged on the
section's final image). Each transaction also advances the **resume marker** — a dd1604 Pending task
of kind `archive_restore`, keyed by the sha256 of `manifest.json`, recording how many lines of which
section are committed. A restore that stops inside the rows (a row refusal, a crash) keeps the
committed transactions and the marker, and says so; restoring the SAME archive again resumes after
them (its committed rows are not "existing records") and re-plans everything else. The marker counts
lines, so the committed ids are asked for again: a record deleted since the stop is written again, never
skipped (RDA-1744). A stop in the media copy says that the marker stays. The marker also
carries the `skipped_references` tally of the committed rows (RCZ-260): the stopped run logs those
drops beside its stop message, and the run that resumes reports them in its own outcome (it never
re-reads those rows).
**The archived id range is reserved before the first row** (RCZ-245): the chunks release the section
counter's lock between them, so each section's counter is first raised — one committed, raise-only
statement (`matrix_write.ts raiseSectionCounterTo`, the explicit-id door's lock, floor and ceiling) —
to its highest pending archived id; a record created during the run (the server need not stop) is
born above the range. The pending ids are then asked again, and a birth meeting an occupied id is a
typed refusal naming the record, never a unique violation. Overwrite consent covers only the records
the FIRST run's plan found existing: the marker records them (`existing`, id ranges per section) and a
resume REFUSES — whatever `onExistingRecord` says — a pending id it finds existing that is not among
them (a record created at that id while the restore was stopped or running: an explicit-id door, the
window before the raise). The refusal names it; move its content and delete it, then resume. A run that stopped
before committing any row leaves no marker, unless it stopped on such a record: then the marker stays,
so the next run judges against the FIRST plan too and refuses again (RDA-945). The marker is deleted once the media copy completes. A
marker whose writing process is still alive refuses a second run of that archive (`archive.refused`).
Gate: `archive_structural_sections_native` C1–C6.

Every restored row DECLARES the engine's post-write obligations through `afterRecordWrite` (the
same hook the create and duplicate doors end in): the save event that drops data-derived caches,
the security reaction (a restored users/profiles row is judged like a save), and the RAG index
event — so a restored record reaches the vector store like any other (the command registers the
write-side hooks before its first row, `scripts/lib/cli_write_hooks.ts`) — and WHAT it changed, for
the observer cascade: a new row is a birth of the archived columns, an overwritten one a replace
of each key's live value by the archived one, so the records that observe a restored record (a
mirror, an info widget, a copy law outside the archive) are recomputed as after the Time
Machine's whole-record restore (WC-2026-11-30-archive-restore-observed; gate
`archive_restore_observers_native`). Pinned by `write_obligations_tripwire` (the restore is a raw
`matrix_write` caller that reaches the hook).

The reader side is confined too: every path a manifest names (`ontology.file`, `sections[].file`,
`media[].path`) is resolved and refused if it escapes the archive directory BEFORE it is read — a
manifest is untrusted input, and `verify` must not be usable to hash arbitrary host files.

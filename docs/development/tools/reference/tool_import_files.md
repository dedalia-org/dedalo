# tool_import_files

Ingests uploaded media files into media sections — extracting EXIF/metadata, applying naming/match strategies and optional custom processors — using ImageMagick and FFmpeg.

## What it does / why & when to use it

`tool_import_files` is the bulk media-ingest tool. The user drops a batch of files (images, audio/video, PDFs) onto the tool's drop zone; the tool moves each file into the target media component's storage, creates the section record it belongs to (or matches an existing one), extracts the capture date from the file's metadata, copies the original filename and any per-import form values into the record, and runs an optional transformation script per file.

Unlike [`tool_import_dedalo_csv`](tool_import_dedalo_csv.md) (which imports *record data* from CSV), this tool imports *media files* and the records that wrap them. Use it whenever you have a folder of files that must become Dédalo media records — typically a `component_image` / `component_av` / `component_pdf` inside an Images/Media section (e.g. `rsc170`), reached through a `component_portal` on a parent record.

Concrete heritage scenario: an oral-history archive (`oh1`) has just digitised a box of photographs. Each scan is named with the interview's section id and a target slot, e.g. `73-portrait-A.tiff`. The archivist opens an `oh1` record, opens the import-files tool on its images portal, drops the whole folder, and the tool: creates one Image record per file under the portal, stores each file as the `original` quality of the image component, reads the EXIF *DateTimeOriginal* into the record's date component, saves the original filename into a text component, and propagates any title/credit typed once in the import form to every new record. A second pass of post-processed `.tiff` files (alpha-channel masters) can be re-attached to the *same* image records by filename, using one of the **match** modes, without creating duplicates.

Key behaviours to know:

- **The filename can drive everything.** `get_file_data()` parses each name with one regex into `{section_id, base_name, letter, extension}`. Supported shapes: `73-my image-A.tiff`, `73-A.tiff`, `73.jpg`, `73-my image.tif`, `My image-A.tiff`, `My image.tiff`. The leading digits are the source `section_id` (empty when the name is non-numeric); the trailing `-A`/`-B` letter selects a target field/slot. The extension is 2 to 8 letters or digits with at least one letter (`.mp4`, `.pages`); a name without one gives no id, base name or letter.
- **The destination is described by a `ddo_map`**, declared in the *target element's* ontology `properties.tool_config.tool_import_files`. Each map entry has a `role` (`target_component`, `target_filename`, `target_date`, `input_component`, `component_option`) that tells the tool what to do with that component.
- **Two roles fill, one replaces.** The `target_filename` and `target_date` roles are only written when the component is empty. `input_component` — a value typed in the Values form — **replaces** that field on every record of the import, the records the match modes find included (for a translatable text, in the languages filled in); a field left empty in the form writes nothing. A `target_filename` declared in the **media component's own** ontology properties is a different thing: every upload, this import included, replaces that field with the new file's name (see [component_image](../../../core/components/component_image.md)). The emptiness is judged on the destination row under its row lock, in the same transaction as the save (`readMatrixKeyForUpdate`), so a value someone saves while the import runs is waited for and kept.
- **Date extraction is per media type.** Images use ImageMagick EXIF, AV uses FFmpeg, PDF uses `pdfinfo` (`-rawdates` → CreationDate). A model the tool does not recognise yields no date (logged, not fatal).

## How it works

### Server

`tools/tool_import_files/server/index.ts` handles **all name-modes** (default/enumerate/named/match); one piece is honestly ledgered (see below). The orchestrator is `import_files`; the rest are helpers it calls (some exposed as API actions, some internal).

`import_files` flow, per uploaded file:

1. **Gate & resolve config.** Declaratively gated `permission: 'targets', minLevel: 2` over every write target the request names — the caller pair `(section_tipo, tipo)`, every `tool_config.ddo_map` entry with a writing role (`target_component`, `target_filename`, `target_date`, `input_component`, `component_option`; `'self'` = the caller section), a `component_option`'s `target_section_tipo`, and any pre-matched `files_data[].section_id`. A portal whose target section resolves from the ontology at run time is re-authorized in the handler before the record is created — and so is **every record the run binds while it runs**: the filename-prefixed record of `enumerate` mode, each matcher hit of the `match` modes, the resolved caller record before the portal link, and the destination of every `ddo_map` role write, each proven with the save door's record-scope rule (`assertRecordWriteTarget`: a positive id inside the caller's projects; global admins unscoped) before the first write into it. A record created by the run itself is admitted as a create is. A per-file refusal reads `<section>/<id> is outside the caller's scope`, and the file is not imported. It reads `import_mode` (`section` | `section_resource` | `default`), `import_file_name_mode`, and the `ddo_map` from `tool_config`, and finds the single `target_component` entry (the media component being filled). Missing `section_tipo`/`tipo` or a missing `target_component` role fail closed; a `ddo_map` with more entries than one request array may hold (`SERVER_REQUEST_MAX_ARRAY`) is refused whole (`request.invalid_options`) before anything else is checked. Then **the membership law** (`import_files_members.ts`): every field the run writes must be a field of the section of the record it lands in. The pairs the request names whose section is known before any record exists — the role writes, the `component_option` portal on the caller (checked in `section` mode only, the one mode that writes it), the portals a selected file processor names on the caller (`crop_50`'s `custom_arguments`), and the media component in the caller section (no `ddo_map`, `section_resource`), in the `target_component`'s section (match modes) or in each portal's target section (`section` mode, and each file processor's portal) — are checked first: one foreign field refuses the whole request (`request.invalid`, `Import refused: '<tipo>' is not a component of section '<section>' — nothing was written`) before any record is created. The pairs bound at run time (the `default`-mode portal's target, every role write and ingest) are checked again right before their write, as a per-file error.
2. **Confine the file.** The client-supplied `key_dir` is sanitized; the per-file name (url-decoded) is confined under the user's upload temp dir before any filesystem access — the same confinement discipline the tool loader/paths module uses internally. Missing files are reported and skipped, not fatal.
3. **Pick / create the destination record**, driven by `import_mode` + `import_file_name_mode`:
   - `match` / `match_freename` — do **not** create records; they *find* existing media records by filename (via `basenamesMatch`, `src/core/tools/import_files_match.ts`) and re-attach the file, copying it once per extra match (each copy gets a name no staged file has, and one whose ingest fails is removed: another upload is never overwritten). Incompatible with record creation. **Both matchers see only records the importer may read** (a global admin: every record): a record outside the importer's scope is never a hit, so a file that matches only such a record reads `<file>: no target record matched` — exactly like a name that matches nothing, never naming the record. `match` also walks the source record (the one the file name's leading digits name) only when the importer may read it. **Before the first copy or ingest of a matched file, every target is checked** — the record, its media component and every `ddo_map` role write (the section routing, the membership law, the caller record a caller-section role needs, the write door), then the role **values** of every target: they are saved through the save door in one transaction that is rolled back (`rehearseRoleWrites`), so a form value the component's model refuses fails the file here, and the rehearsal leaves no value, Time Machine row or run behind. One refusal fails the whole file and nothing of it is written (no media, no role value, no run; the staged upload stays). In `section_resource` mode a `target_filename` declared in the caller section writes the **calling** record, so such a map needs the tool opened from a record: launched from the list, the file is refused before anything is imported ("no caller section_id was provided").
   - `enumerate` — the leading digits in the name are taken as the target id; the first file per id creates the record, later files reuse it.
   - `named` — files sharing the same `base_name` reuse one freshly created record (so `ánfora-A.jpg` and `ánfora-B.jpg` land in the same record); otherwise a new record is created. The group remembers its record only once the file that created it was saved: when that file is refused, the record goes with it and the group's next file creates it anew.

   A record the import **creates** here (`enumerate` with no record at that id, `named`, the plain default) is not written yet: it is only planned (`planHost`), and created inside the file's transaction (step 5). An existing record is checked for scope now.
   - `default` — a brand-new section record per file (or, in `default`/`section` portal modes, a new child created through the caller `component_portal` via the standard `saveComponentData` `add_new_element` path). Each file's portal link is its own ordinary save of the caller portal, committed with that file (owner ruling 2026-12-14: never held past a file's commit): the history keeps one entry per file, each with the portal as that file left it, so N files into one portal store about N²/2 locators of history.
4. **Run the processor or import directly.** If the file carries a `file_processor` selection, the named processor runs **inside this loop** (an unregistered name is a per-file error): the host record is resolved first (the same `enumerate` / `named` / create-fresh resolution an ordinary file gets, so a run with no caller record never writes to record 0), then the processor stages its output files, and each output that names a portal is added as a new child through that portal on the host record (`preparePortalUnit`; role writes read the original upload). For `crop_50` that is two portal children, obverse and reverse. A host the import creates does not exist while the processor runs: the processor receives `section_id: null` (it only produces files), and the host is created with every output's child in the file's one transaction. Without a selection the file is imported straight in.
5. **Write the file + the data.** The media component is instantiated at the requested quality (`custom_target_quality` or original), the file is ingested through the shared upload pipeline (`processUploadedFile`, `src/core/media/ingest/process_uploaded_file.ts` — the same pipeline every media tool uses to build the standard qualities). The `ddo_map` roles are then applied: filename (`target_filename`, optionally `only_basename`), metadata date (`target_date`), and form inputs (`input_component`). Every role of the file is authorized before the first one is saved (`authorizeRoleWrites`), so a refused role never leaves an earlier role's value behind. A role **value** the save refuses leaves nothing behind either: outside the match modes **one file is one transaction** (`runFile`) — the host record the import creates for it (the list's "Add images", `named`, an `enumerate` id with no record), the portal child (`section` and `default` modes, and every output of a file processor), the host's link to it and every role write — so a refused value rolls all of them back and the file is reported as failed with none of them written (RCZ-117). On an existing host with no portal nothing is created: the values are first saved in a rolled-back rehearsal (`rehearseRoleWrites`), as in the match modes, and the run is minted only by a write that lands. The media ingests run after the transaction commits (disk work cannot join it); on either path every output's ingest is tried: one that fails is its own error line, named by that output's file, and leaves its committed record without media (the run's revert removes it); the other outputs still get theirs. Once every output of a file is imported, the uploaded source is deleted from the staging folder; while one is missing, it stays. A processor's outputs that were not imported (the split was refused, or an ingest failed) are removed from the staging folder, so a retry splits the upload again. Outside the match modes the role writes come before the media ingest; in the match modes the media of each target is ingested first, and every target's roles were already authorized (step 3).
6. **Report.** Succeeds with `ok({ summary, errors, imported, stopped, files_not_reached, bulk_process_id })`: `summary` is the imported-of-total sentence, which starts with `Stopped.` when the job was stopped (then `stopped` is `true`, `files_not_reached` holds the `tmp_name` of every file left, the Values form is kept, and the client keeps those files in its list), `errors` the per-file failures (one bad file never aborts the batch, so a run in which every file failed still answers `ok: true` — read `errors`; each entry is `<file name>: <sentence>`, the refusal's vetted operator sentence or its code's wire sentence — never the raw exception text, which names server paths and stays in the log), `imported` the number of records created, and `bulk_process_id` the run to revert the whole import by (`null` when nothing was written — except that a file whose transaction rolled back after the run was minted — a portal file, or a host the import created — leaves that run, empty: no Time Machine row carries it, see step 5). The client runs the action in the background, so the immediate answer is the job handle (`ok(true)` with the `job_id` extension key); the job's terminal frame carries the handler's whole envelope as its `data`, so this object is `response_data(frame.data)`.

`file_processor` is gated via `getFileProcessor` (`src/core/tools/import_files_match.ts`) — an **allowlist of registered named processors**, populated by `registerFileProcessor(name, fn)`. One processor is registered, at module load (`tools/tool_import_files/server/index.ts`): `crop_50` (`cropCoinPair`, `src/core/media/tools/crop_coin_pair.ts`). Every other name fails closed — deny-loudly — with `tool.unsupported_target`.

**`crop_50`** splits a white-background photo of a coin into its two faces (bilevel mask → ImageMagick connected components → the left/right pair, refused when the two regions are not of similar area), crops each, pads the shorter to the taller's height, and stages both beside the source. It takes every image format the image component accepts (`DEDALO_IMAGE_EXTENSIONS_SUPPORTED`); the two faces of a format ImageMagick does not write as one image (`bmp`, `psd`, `heic`, a camera raw) are written without loss as `tif` or `png`, and each output is ingested under its own extension, not the upload's (`ops.outputExtension`; one the media component does not accept is refused before any record is written). It creates no record itself. Its destinations come from its own entry in the button's `tool_config.file_processor` (sent as `file_processor_properties`): `custom_arguments` holds exactly two portal tipos, in order — the first receives the left face (obverse), the second the right (reverse). Example from the numismatics install (`monedaiberica`), button `numisdata256` (`button_import`, *Add images*) of the *Numismatic object* section `numisdata4`; `numisdata164` (*Obverse*) and `numisdata165` (*Reverse*) are `component_portal`s of that section:

```json
{
    "name": "Split image 50%",
    "function_name": "crop_50",
    "custom_arguments": {
        "destination_1": "numisdata164",
        "destination_2": "numisdata165"
    }
}
```

`crop_50` throws no error code of its own: it answers `{ok: false, message}` when an input is missing (`crop_50: missing file_path/file_name/user_id/key_dir`), when `custom_arguments` does not name exactly two portals, or when the split fails (one fixed sentence: the photo does not show exactly two coin-sized objects on white, or an ImageMagick step failed — the reason goes to the server log only). Inside `import_files` that message becomes the file's line in `errors` and the batch goes on; through the standalone action below it is `tool.action_failed`. The portals it names are checked against the caller section before any record is created (step 1, membership law).

The standalone `file_processor` action builds the processor's input **server-side**: the file is the caller's own staged upload (`stagingDir(<caller>, key_dir)` + `tmp_name`) and the user is the caller — a client-sent `file_path` or `user_id` is never read. It refuses any processor that produces output files (`tool.unsupported_target`, after removing what the processor staged): it has no portal machinery to ingest them, so `crop_50` runs only through `import_files`.

The match helpers are also API actions:

- `get_media_section_match_from_souce` — uses the source record (`section_tipo` + the id parsed from the filename) to read its related media locators, then compares the uploaded basename (extension-ignored) against each media record's stored filename component, returning the matching media section ids (distinct integers). Only media records the reader may read are compared and returned; an unreadable source answers `[]`.
- `get_media_section_match` — searches for media records whose filename equals `<basename>.` (the trailing dot is a boundary marker so `my_image.` does not also match `my_image2.tiff`), returning the matching ids the reader may read. It reads a bounded window of candidates (`DEDALO_SEARCH_CLIENT_MAX_LIMIT`) and refuses a full one (`resource.conflict`, "more than N records of <section> may hold this file name"): the window is taken after the read scope, inside the candidate query, so it counts only records the reader may read.

Internal-only helpers (filename parsing, media-file writing, per-role data application) are plain functions, not exposed as actions.

### Client

`tools/tool_import_files/js/tool_import_files.js` wires the standard tool lifecycle and opens in a **window** (per the `dd1335` property `open_as: "window"`). On `init` it builds `key_dir` as `<caller.tipo>_<caller.section_tipo>`. On `build` it loads the `target_component` element context and spins up two services:

- `service_upload` in multi-file mode (`multiple: true`) — the upload drop zone, seeded with the allowed extensions, the `key_dir`, the `component_option` map entries and the `file_processor` list (so each file can be assigned a processor in its preview row).
- `service_tmp_section` — a temporary in-memory section that renders the `input_component` fields once; the values typed there are read on submit (`get_components_data()`) and propagated to every imported record.

`render_tool_import_files.js` builds the options panel: a quality selector (`custom_target_quality`, defaulting to `original`), a per-file processor selector, the component-option (target slot) selector, and — only when `import_mode` is `section`/`section_resource` — the checkboxes that flip `import_file_name_mode` between `enumerate` (name indicates id), `named` (same name → same section), `match` (matching id) and `match_freename` (matching name).

The import button calls `tool_import_files.prototype.import_files`, which sends a `dd_tools_api` / `tool_request` RQO built by `create_source(self, 'import_files')`, with `background_running: true` and a 3600 s timeout (long-running CLI job).

## Actions & options

`apiActions` is declaratively gated per action. `backgroundRunnable = ['import_files']` — only `import_files` is allowed to run detached.

| Action | Permission gate | Key options it reads | Returns |
| --- | --- | --- | --- |
| `import_files` | declarative `permission: 'targets', minLevel: 2` on the caller pair + every `ddo_map` write destination (see step 1) | `tipo`, `section_tipo`, `section_id`, `tool_config` (`{ddo_map, import_mode, import_file_name_mode, file_processor}`), `files_data` (`[{name, file_processor, component_option}]`), `components_temp_data`, `key_dir` (sanitized), `custom_target_quality` | `data`: `{ summary, errors, imported, bulk_process_id }` (see step 6; in the background, the terminal frame's `data` is this envelope) |
| `file_processor` | declarative `permission: 'section', minLevel: 2` | `file_processor` (function name), `file_processor_properties` (processor defs from tool config), `file_name`, `tmp_name` + `key_dir` (the caller's own staged file; the path and the user are built server-side), `section_tipo`, `section_id`, `tool_config`, `custom_target_quality`, `components_temp_data` | `data`: `true` when the processor succeeds. An unregistered name, or any processor that produces output files (`crop_50` — run it through the `import_files` per-file flow instead), is refused with `tool.unsupported_target`; a processor that fails is refused with `tool.action_failed` |
| `get_media_section_match_from_souce` | declarative `permission: 'targets', minLevel: 1` on the source record and the `(target_section_tipo, target_filename.tipo)` pair (read-only lookup; called internally by `import_files` for `match` mode) | `section_id` (from filename), `section_tipo`, `target_section_tipo`, `full_name`, `target_filename` | `array` of matching media `section_id` values — only records the reader may read |
| `get_media_section_match` | declarative `permission: 'targets', minLevel: 1` on the `(target_filename.section_tipo, target_filename.tipo)` pair (read-only search; `match_freename` mode) | `target_filename` (`{tipo, section_tipo}`), `full_name` | `array` of matching `section_id` values — only records the reader may read |

`ddo_map` roles (declared in ontology, consumed by the server):

| Role | Effect |
| --- | --- |
| `target_component` | The media component the file becomes (e.g. `component_image`). Exactly one required. |
| `target_filename` | Text component that receives the original filename (only if empty; `only_basename: true` stores the parsed base name without id/field/extension). Also the field the **match** modes search. |
| `target_date` | Date component that receives the EXIF/metadata capture date (only if empty). |
| `input_component` | A form field rendered once; its value (per-language for translatable) is propagated to every imported record. |

A writing-role entry (`target_filename`, `target_date`, `input_component`) must live in the **caller section** or in the **target section** (the media record's section): its destination id is the caller record's or the target record's, and an id resolved in one section addresses nothing in a third. An entry declared elsewhere is refused per file (`neither the caller section … nor the target section`), never routed to a record that merely shares the number. A `component_option` portal must likewise live in the caller section (`'self'`).
| `component_option` | A selectable target slot/portal (the `-A`/`-B` letter), chosen per file in the UI; `default: true` marks the fallback. |

A `ddo_map` entry's `section_tipo` may be `"self"`, which the server replaces with the current `section_tipo` (virtual-section case).

## How it is registered & surfaced

`tools/tool_import_files/register.json` is a **column-keyed dump** (`string`/`relation`/`misc`/… keyed by component tipo — a seeded matrix-row snapshot, not a hand-authored file); `importTools()` passes it through as-is (see [register.json reference](../register_json.md)). Essentials decoded from its ontology tipos:

- `dd1326` name → `tool_import_files`; `dd1327` version and `dd1328` minimum Dédalo version (the current values are in the file); `dd1644` developer → "Dédalo team".
- `dd1335` properties → `{ "open_as": "window", "windowFeatures": null }` — opens in its own window, not a modal.
- `dd1331` show_in_inspector = No (dd64/2) and `dd1332` show_in_component = Yes (dd64/1); `dd1354` active → on. `dd1330` affected_models is empty.
- `dd1372` labels carry the UI strings: `target_component`, `file_processor`, `quality`, `crop_50`, `name_indicates_id`, `matching_id`, `matching_name`, `match_name_with_previous_upload`, `replace_existing_files`, `new_files`, …

Surfacing is element-driven in `getElementTools` (`src/core/tools/registry.ts`). Critically, this tool does **not** appear on every component of the affected model — only on those whose ontology `properties.tool_config.tool_import_files` is configured with a valid `ddo_map` (the `dd1362` implementation note documents exactly this). In practice it surfaces on a configured `component_portal` (e.g. `oh17` on section `oh1`) and renders inline on that component, never in the inspector. The client takes its target from `self.caller` (`tipo`, `section_tipo`, `section_id`).

## Examples

### Ontology configuration (`tool_config` on the target element)

Set on the portal component's ontology properties (sample for `oh17` on `oh1`, writing into the Images section `rsc170`):

```json
"tool_config": {
    "tool_import_files": {
        "ddo_map": [
            { "role": "target_component", "tipo": "rsc29",  "section_id": "self", "section_tipo": "rsc170" },
            { "role": "target_date",      "tipo": "rsc44",  "section_id": "self", "section_tipo": "rsc170" },
            { "role": "target_filename",  "tipo": "rsc398", "section_id": "self", "section_tipo": "rsc170" },
            { "role": "input_component", "mode": "edit", "tipo": "rsc23", "section_id": "self", "section_tipo": "rsc170" }
        ]
    }
}
```

### Client tool_request (as the JS issues it)

Built by `create_source(self, 'import_files')` and sent through `data_manager.request` with `background_running: true`:

```js
const rqo = {
    dd_api  : 'dd_tools_api',
    action  : 'tool_request',
    source  : create_source(self, 'import_files'), // { model:'tool_import_files', action:'import_files', ... }
    options : {
        background_running    : true,
        tipo                  : 'oh17',     // the configured portal component
        section_tipo          : 'oh1',
        section_id            : 5,
        tool_config           : self.tool_config, // includes ddo_map, import_mode, import_file_name_mode, file_processor
        files_data            : [
            { name: '73-portrait-A.tiff', file_processor: null, component_option: '' }
        ],
        components_temp_data  : [ /* values from the input_component form */ ],
        key_dir               : 'oh17_oh1',
        custom_target_quality : 'original'
    }
}
```

`files_data` is one request list: past `SERVER_REQUEST_MAX_ARRAY` entries the request is refused `request.budget_exceeded` by the gate, before the job starts, and its entries are charged to the request's work budget. The files are imported one per event-loop turn (a Stop reaches the run between two files). While the job runs, a progress frame (`msg`, `counter`, `total`, `total_ms`, `current_time`, `file`, `errors`, `errors_total`) is published at most every 200 ms and always for the last file; its `errors` is the latest 20 failures and `errors_total` their count — the whole list is the final report's.

The server replies at once with the background job handle, and the stream's final frame carries the run's envelope (per-file failures are payload in `data.errors`; the batch never aborts on one file):

```json
{
  "ok": true,
  "request_id": "…",
  "data": {
    "summary": "OK. Imported 1 of 1 (… mode).",
    "errors": [],
    "imported": 1,
    "stopped": false,
    "files_not_reached": [],
    "bulk_process_id": 12
  }
}
```

## Related

- `tool_upload` — the generic post-upload mover (`process_uploaded_file`) that `tool_import_files` builds on for storing files (no dedicated page yet; see the [tools catalog](index.md)).
- [tool_media_versions](tool_media_versions.md) — manage the qualities/versions this tool creates (build, rotate, delete, conform headers).
- [tool_posterframe](tool_posterframe.md) — posterframe from AV; `tool_image_rotation` — rotation/crop of image files (see the [tools catalog](index.md)).
- [tool_import_dedalo_csv](tool_import_dedalo_csv.md), [tool_import_marc21](tool_import_marc21.md), [tool_import_rdf](tool_import_rdf.md), [tool_import_zotero](tool_import_zotero.md) — the other importers (record data / bibliographic / RDF; `tool_import_zotero` also uploads associated PDFs).
- [Importing data](../../../using/importing_data.md) — the per-component import-data contract (this page covers *files*; that one covers *record data*).
- [Exporting data](../../../using/exporting_data.md) — the export side ([tool_export](tool_export.md)).
- [Creating tools](../creating_tools.md), [Server contract](../server_contract.md), [Security](../security.md) — the tool model, the `ToolServerModule` contract, and the confinement/allowlist rules this tool exemplifies.
- Source: `tools/tool_import_files/server/index.ts`; shared match core: `src/core/tools/import_files_match.ts`; media ingest: `src/core/media/ingest/process_uploaded_file.ts`.

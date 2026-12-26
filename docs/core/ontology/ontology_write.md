# ontology (build layer)

> The ontology **write/compile** layer: it manages the **editable** ontology stored in the matrix tables and compiles it into the flat runtime `dd_ontology` table that drives every request.

> See also: [Ontology concept](index.md) · [request_config presets](request_config_presets.md) · [Sections](../sections/index.md) · [Components](../components/index.md) · [Architecture overview](../architecture_overview.md)

This page is the **module-level reference** for the ontology write/compile
layer. For the conceptual model — *what the ontology is*, TLDs, the model/node
correspondence, shared vs local ontologies — read [Ontology](index.md) first;
this document does not repeat that material.

!!! warning "This is the *build* layer, not the runtime accessor"
    The module application code uses at request time to read a node (model,
    label, parent, translatable, relations) is **`resolver.ts`**
    (`src/core/ontology/resolver.ts`), *not* the modules on this page. The
    modules described here manage the editable definitions and **compile** them
    into the `dd_ontology` table that `resolver.ts` then reads. Regular code
    should treat ontology nodes as read-only and go through `resolver.ts`;
    structural changes go through the write drivers below. See
    [How it fits with the rest of Dédalo](#how-it-fits-with-the-rest-of-dedalo).

## Role

The build layer is **stateless**: no instances, no per-request objects — a set
of plain exported functions, split by concern across separate modules rather
than concentrated in one god-object, matching the horizontal-engine
architecture used throughout the engine.

| concern | module |
| --- | --- |
| Parse ONE editable record into a node | `src/core/ontology/parser.ts` |
| Orchestrate writes (single / bulk / regenerate / provisioning) | `src/core/ontology/ontology_write.ts` |
| The `dd_ontology` table's own read/write primitives | `src/core/db/dd_ontology.ts` |
| Cascade-delete a whole TLD | `src/core/ontology/ontology_delete.ts` (`deleteOntologyMain`) — trigger-based: it fires when a `hierarchy1`/`ontology35` registry record is deleted, not as a standalone call |
| Import / export a whole ontology as files | `src/core/ontology/data_io.ts` + `src/core/ontology/data_io_import.ts` |
| Version update (fetch a newer shared ontology and apply it) | `src/core/ontology/ontology_update.ts` |

Together they operate on a **two-tier representation**:

1. **The editable representation** — the ontology as ordinary Dédalo records,
   so curators can edit it in the back office like any other data:
   - `matrix_ontology_main` (section `ontology35`, `ONTOLOGY_MAIN_SECTION` in
     `src/core/ontology/ontology_tipos.ts`) — one record per **TLD** (the
     "ontology main": its name, TLD code, `target_section_tipo`, main language,
     typology, order, active flags).
   - `matrix_ontology` per-TLD section (`<tld>0`, e.g. `dd0`, `oh0`,
     `ontologytype3`) — one record per **node** (its tld, parent, model,
     order, translatable flag, relations, term, properties).

2. **The runtime representation** — the flat `dd_ontology` table, one row per
   `tipo`, holding the parsed/denormalized node that `resolver.ts` reads on
   every request. `parser.ts` + `ontology_write.ts` are the **compiler** that
   walks the editable records and upserts `dd_ontology` rows
   (`parseSectionRecordToOntologyNode()` → `upsertDdOntologyNode()`).

```mermaid
flowchart LR
    EDIT["Editable records<br/>matrix_ontology_main (ontology35)<br/>matrix_ontology (&lt;tld&gt;0)"]
    ONT["parser.ts + ontology_write.ts<br/>(build / compile layer)"]
    DDONT[("dd_ontology<br/>flat runtime table<br/>one row per tipo")]
    NODE["resolver.ts<br/>(runtime accessor)"]
    APP["section/read.ts / relations engines /<br/>request_config / search ..."]
    EDIT -->|"parseSectionRecordToOntologyNode()<br/>insertDdOntologyRecord()<br/>setRecordsInDdOntology()"| ONT
    ONT -->|"upsertDdOntologyNode()"| DDONT
    DDONT -->|"getModelByTipo / getTermByTipo /<br/>getNode / getMatrixTableFromTipo"| NODE
    NODE --> APP
```

## Responsibilities

- **Compile editable records → `dd_ontology`.** Parse one section record into a
  `DdOntologyNode` (`parseSectionRecordToOntologyNode()`) and upsert it
  (`insertDdOntologyRecord()`); do it for an explicit set of records
  (`setRecordsInDdOntology()`, one id or an id list — never an implicit
  whole section) or re-derive a whole TLD (`rebuildOntology()`).
- **Keep every node at its own address.** A record of `<tld>0` with
  `section_id` N projects the node `<tld>N` and nothing else: the tipo comes
  from the record's address, never from what its TLD field (`ontology7`)
  says. A record whose TLD field names another TLD is refused
  (`ontology.invalid_node`) instead of overwriting that TLD's node, and a
  section that is not a `<tld>0` section (`test3`, `ontology1`,
  `localontology0`, the registry `ontology35`) never projects nodes.
- **Move a node with its record.** Deleting a node record (or emptying its
  data) removes its node; restoring a deleted record from the Time Machine
  re-projects it (only into a TLD whose `<tld>0` root is projected). Deleting
  or restoring a local override re-parses the node it overrides. All of it
  runs inside the record's own transaction. Writing a record's content into
  `dd_ontology` stays a developer action: when a user who is not a developer
  restores a record, or deletes or restores an override, the record changes
  but the node does not, and `inspectOntology()` reports it as drift for a
  developer to apply. Removing the node of a deleted record happens for
  everyone.
- **Order every writer of a TLD's nodes.** A rebuild, a TLD teardown, a
  per-record projection and a record delete or restore each take the TLD's
  projection lock (`lockOntologyProjection()`, `src/core/db/dd_ontology.ts`)
  inside their transaction before their first read, so a rebuild cannot
  re-insert the node of a record deleted while it ran, nor remove one
  restored while it ran.
- **Resolve node fields from the editable side.** Read each definition
  component (tld, parent, model, order, translatable, relations, term,
  properties) off the matrix record, applying the **local-overwrite**
  resolution (`getOverwriteLocator()`) so project-specific overrides win.
- **TLD ↔ section-tipo mapping.** `mapTldToTargetSectionTipo()` (`dd` → `dd0`,
  throws on an unsafe TLD) in `src/core/ontology/tld.ts`; build a node's `tipo`
  and term-id from a locator (`getTermIdFromLocator()`, `parser.ts`). The
  inverse direction needs no dedicated function: `getTldFromTipo()` (a general
  tipo-prefix extractor) already gives every caller the TLD it holds.
- **Ontology-main (TLD) metadata.** Look up the main record by TLD
  (`getOntologyMainFromTld()`); read a TLD's TLD string, typology, and full
  name/term data (`getMainTld()`, `getMainTypologyId()`, `getMainNameData()`,
  all in `ontology_write.ts`). The active-elements tree-boot projection lives in
  `src/core/area/tree.ts` (the area_thesaurus/area_ontology boot payload), not
  in the ontology write module — it is a *read*, so it sits with the resolver
  side of the split. A TLD's root-node display order is read by a private
  `getMainOrder()` helper local to `src/core/ts_object/search.ts`, where the
  thesaurus search needs it.
- **Lifecycle of a whole ontology (TLD).** Create the main section + parent
  grouper + ontology-section node (`createMainSection()` /
  `syncMainSectionFromDefinition()` / `ensureMainSection()`, `createParentGrouper()`,
  `createDdOntologyRootNode()`); cascade-delete a TLD (`deleteOntologyMain()`,
  `src/core/ontology/ontology_delete.ts`).
- **Thesaurus/tree roots.** The children that seed a tree view are folded into
  the tree-boot projection in `src/core/area/tree.ts` (`root_terms` from
  `hierarchy45`/`hierarchy59`). The write-side sibling reorder is
  `syncOrderToDdOntology()`, consumed by the tree's `save_order` action — see
  [`ts_object`](ts_object.md) for that surface.
- **Cache invalidation is structural, not a manual step.** Every `dd_ontology`
  write ends by calling `clearOntologyDerivedCaches()`
  (`src/core/ontology/cache_invalidation.ts`), the single chokepoint every
  cache-owning module registers with. There is no reset hook to remember.

## Key concepts / data model

| concept | where | meaning |
| --- | --- | --- |
| **ontology main** | `matrix_ontology_main` = `ontology35` (`ONTOLOGY_MAIN_SECTION`) | One record per TLD. Holds the TLD code (`hierarchy6`), `target_section_tipo`, name/term, main lang, typology, order and active flags. |
| **target section tipo** | derived: `<tld>0` | The section under which a TLD's nodes live. `dd` → `dd0`, `oh` → `oh0`. The mapping is purely string concatenation (`mapTldToTargetSectionTipo()`, `src/core/ontology/tld.ts`). |
| **node record** | `matrix_ontology` under `<tld>0` | One editable record per node, with definition components: tld (`ontology7`), parent (`ontology15`), model (`ontology6`), order (`ontology41`), translatable (`ontology8`), relations (`ontology10`), term (`ontology5`), machine name (`ontology43`), use machine name (`ontology44`), properties (`ontology18` + css `ontology16` + rqo `ontology17` + v5 `ontology19`). All named in `src/core/ontology/ontology_tipos.ts`. |
| **dd_ontology row** | `dd_ontology` table | The compiled, flat runtime node keyed by `tipo`. Read by `resolver.ts`, written by `src/core/db/dd_ontology.ts`. |
| **tipo** | `<tld><section_id>` | A node's runtime id, built from its TLD + the editable record's `section_id` (`` `${tld}${sectionId}` ``). |
| **overwrite (local ontology)** | section `localontology0` | A local record linked to a shared node through `ontology42` (Overwrite) that overrides selected fields when that node is parsed. `getOverwriteLocator()` (`parser.ts`) finds it. **Canonical-only**: tld, `is_model`, `is_translatable`, order. **Term** merges per language. **Properties** go per top-level key (`css` and `source` included): a key the override states replaces the shared key whole, unstated keys are kept, and `null` in the override's `ontology18` removes a key. Parent, model/model_tipo, relations and propiedades are replaced when the override fills them. An override record is never a node itself. |

!!! note "What `parseSectionRecordToOntologyNode()` resolves"
    For each node it reads (overwrite-favoured where applicable): **TLD**
    (mandatory, canonical-only — returns `null` if empty), **parent** (term-id of the parent
    locator; `null` for the `dd1`/`dd2` roots), **is_model** (canonical-only),
    **model** + **model_tipo** (overwrite-aware; `model` = the
    [machine name](machine_names.md) of the model node. Only when a node carried from an
    older ontology has none yet does the engine take its `lg-spa` term instead, and it counts
    each case), **machine_name** + **use_machine_name** (`ontology43`, `ontology44`), **order_number** (canonical-only,
    integer-cast, empty → `null`), **is_translatable** (canonical-only, default
    `true` when missing), **is_main** (`tipo === <tld>0`), **relations** (each resolved to
    `{tipo}`), **properties** (merging css and source/`request_config`
    sub-components), legacy **propiedades** (v5, stored as pretty-printed JSON
    text so legacy readers see byte-identical output), and the **term**
    (`{lg-*: value}`; an override's languages merge over the canonical ones).

## Instantiation & lifecycle

There is **nothing to instantiate** — every function is a plain exported
`async function`, called directly:

```ts
import { setRecordsInDdOntology, insertDdOntologyRecord } from
  'src/core/ontology/ontology_write.ts';

// Compile an explicit set of editable records of a section into dd_ontology
const response = await setRecordsInDdOntology({ sectionTipo: 'oh0', sectionIds: [12, 13] });
// response = { ok, msg, errors, total, processed_count }
// A call with no sectionId / sectionIds is refused (no whole-section default).

// Compile a single node and UPSERT it into dd_ontology; returns its tipo
const tipo = await insertDdOntologyRecord('oh0', 12); // 'oh12'; null if its TLD field is empty
// Throws ontology.invalid_node when the record names another TLD, or for a
// section that holds no nodes (e.g. 'test3').
```

No cache-reset call is needed afterward — `upsertDdOntologyNode()` (the
underlying write primitive in `src/core/db/dd_ontology.ts`) already fans out
`clearOntologyDerivedCaches()` on every write.

## Public API

Grouped by concern, naming the real export and its module. Return shapes are
taken from the TypeScript signatures.

### Compile editable records → dd_ontology

| function | module | purpose |
| --- | --- | --- |
| `parseSectionRecordToOntologyNode(sectionTipo, sectionId)` | `ontology/parser.ts` | Build a `DdOntologyNode` from one editable matrix record: resolve tld/parent/model/order/translatable/relations/term/properties (overwrite-favoured). Returns the node, or `null` if the mandatory TLD value is empty. |
| `insertDdOntologyRecord(sectionTipo, sectionId)` | `ontology/ontology_write.ts` | Parse one record (above) then upsert it into `dd_ontology` through the guarded primitive (`projectOntologyNode()`, `section_record/ontology_projection.ts`). Returns the resulting `tipo`, or `null` when the record has no TLD. Throws `ontology.invalid_node` when the record parses outside its own address (another TLD) or the section is not a `<tld>0` section. |
| `setRecordsInDdOntology(target)` | `ontology/ontology_write.ts` | Compile an explicit scope of one `<tld>0` section: one record (`sectionId`) or an id list (`sectionIds`). Any other section is refused before any work (the registry `ontology35` included — see `syncOntologyActivation()`). A record refused by the guard is an error line; the rest still run (partial success). Returns `{ok, msg, errors, total, processed_count}`. |
| `projectOntologyRecordLifecycle(sectionTipo, sectionId, event, relation)` | `section_record/ontology_projection.ts` | The record-lifecycle hook, called inside the record's transaction by the delete doors (`death`) and the undelete chokepoint (`birth`): removes / re-projects the record's node, or re-parses the node an override addresses. Not called by applications directly. |
| `syncOrderToDdOntology(...)` | `ontology/ontology_write.ts` | Write the sibling display order back into `dd_ontology` after a tree reorder. Called by the `save_order` tree action (`src/core/ts_object/ts_api.ts`). Only an ontology node record (`<tld>0/<id>`, node `<tld><id>`) is mirrored, under a parent that is one too: a thesaurus reorder (`es1/3`, which spells the same `es3`) writes nothing here. Only a developer's reorder is mirrored, inside the reorder's own transaction and under each mirrored tld's projection lock. Anyone else's reorder leaves the node for `tool_ontology` to report as `stale`. |

### Rebuild a TLD — the single authority

`dd_ontology` is a projection of `matrix_ontology`; keeping the two consistent lives in **one**
module, `src/core/ontology/ontology_state.ts`. Nothing else deletes a TLD's nodes wholesale (guarded by
`test/unit/ontology_single_writer_tripwire.test.ts`): the ontology update, the registry
activation and the TLD teardown all go through it. This replaced the retired
`regenerateRecordsInDdOntology`, whose only rollback was a leftover `dd_ontology_bk` table.

| function | module | purpose |
| --- | --- | --- |
| `inspectOntology(tld)` | `ontology/ontology_state.ts` | **Pure read.** The drift of one TLD: nodes `missing` / `stale` / `orphaned` vs the parsed source, plus `mainNodeOk` and `inSync`. Compared by meaning (jsonb key order normalized, empty ≡ null, `propiedades` parsed) so formatting is not false drift. The `<tld>0` root is not parsed from a record but derived from the TLD's registry record, so it is compared with that: a root hung under any grouper other than `ontologytype<N>` (`N` = the registry record's typology, 15 when it states none) is `stale` drift on `parent`, which `rebuildOntology` repairs. A TLD with no registry record is not compared (nothing derives its root). A TLD that holds nodes and not one source record (an archive restore brought its definitions) reports them in `sourcelessNodes`: not `orphaned` drift, and not `inSync`. |
| `rebuildOntology(tld, userId?, {reclaimIds?, mainNode?})` | `ontology/ontology_state.ts` | **Transactional, id-stable re-derive** — the ONE writer. In one `withTransaction` every stored row the parse does not produce is deleted (orphans) and every parsed node is upserted over its row, so it keeps its id; the new projection is published atomically and a failure rolls back. A record naming another TLD is refused and named in `errors`. A TLD with nodes and no source record is refused whole (`noSource`), and nothing is deleted. Because the whole TLD is parsed before anything is written, a node whose model node belongs to the same TLD takes its `model` from that model's parsed term, not from its stored row: a model added or renamed in the source reaches every instance in the same rebuild. The ontology update adds a second pass for models that live in another updated TLD. `reclaimIds` deletes further rows by id in the same transaction (the identifier-grammar repair). `mainNode`: `'ensure'` (default) creates the TLD's registry record when missing, then rebuilds `<tld>0` from it; `'existing'` (the ontology update, the activation) writes nothing outside the TLD: it never writes the registry, and re-derives `<tld>0` from the registry record (when one exists) under its typology grouper `ontologytype<N>` by name, without building that grouper. |
| `retractOntology(tld)` | `ontology/ontology_state.ts` | Delete every node of a TLD in one transaction — the TLD teardown (`ontology_delete.ts`): an uninstalled TLD holds no nodes. |
| `syncOntologyActivation(mainSectionIds, userId?)` | `ontology/ontology_state.ts` | For each registry (`ontology35`) record whose TLD is **active** — `dd_ontology` still holds rows of it: a projection that drifted is re-derived in full (`rebuildOntology`, `mainNode: 'existing'`); one already in sync only gets its `<tld>0` root re-planted from the registry record. A TLD with no rows is left empty: this door never re-activates nor retracts a TLD (a TLD is active while `dd_ontology` holds its rows; the `hierarchy4` flag does not activate it). |

!!! note "A malformed reference is dropped and reported, never projected"
    When a source record's parent, model or related-term locator composes into something
    that is not a tipo (a `section_id` of `'1 OR'` would give `zzgs1 OR`), or its
    `properties.alias_of` is not one, the parser drops that reference from the node
    (`parent` / `model_tipo` become null, the relation entry is skipped, `alias_of` is
    removed) and the rebuild names the source record in its message and in
    `state.invalidReferenceRecords` (`{source, tipo, column, value}`). An order above 9999, which
    the column cannot hold, is dropped and named the same way (`column: 'order_number'`). It is a warning, like
    `tldlessRecords`, not drift: one bad record never fails its whole TLD.

!!! note "The incremental `ensureOntology` companion was removed (2026-08-11)"
    A second, non-destructive writer used to apply only the delta. Its sole advantage over
    the rebuild was avoiding a momentarily-empty ontology, which stopped being true once the
    rebuild became transactional — leaving a strictly weaker writer beside the stronger one,
    and a second write path to keep in step with the parser. `inspectOntology` still answers
    "what drifted"; `rebuildOntology` is what you run about it.

### Node-field resolution helpers

| function | module | purpose |
| --- | --- | --- |
| `getTermIdFromLocator(locator)` | `ontology/parser.ts` | Build a node's term-id (`<tld><section_id>`, e.g. `dd55`) from a locator: fast path from the TLD string, slow fallback reading the TLD component off the pointed record. Returns `null` if unresolvable, or if the result is not a valid tipo. |
| `getOverwriteLocator(sectionTipo, sectionId)` | `ontology/parser.ts` | Find the local-ontology override (`localontology0`) linked to this node through `ontology42`, or `null` (lowest `section_id` when several). Returns `null` for model nodes (canonical `ontology30`) and for local-ontology records themselves. |
| `root_terms` projection | `area/tree.ts` | The children that seed a thesaurus tree view (`hierarchy45`, or `hierarchy59` in the model view) — folded into the tree-area boot payload rather than a standalone helper. |

### TLD ↔ section-tipo mapping

| function | module | purpose |
| --- | --- | --- |
| `mapTldToTargetSectionTipo(tld)` | `ontology/tld.ts` | `<tld>` → `<tld>0` (e.g. `dd` → `dd0`). Throws if the TLD is unsafe. |
| `getTldFromTipo(tipo)` | `ontology/tld.ts` | The inverse direction: extract the TLD prefix from any `tipo`. |
| `safeTld(tld)` | `ontology/tld.ts` | Validate a TLD before it reaches a query or a table name. |

### Ontology-main (per-TLD) lookups

| function | module | purpose |
| --- | --- | --- |
| `getOntologyMainFromTld(tld)` | `ontology/ontology_write.ts` | Find the `matrix_ontology_main` row (`{section_id}`) for a TLD, or `null`. The TLD is sanitised first. |
| `getMainTld(sectionId, sectionTipo)` | `ontology/ontology_write.ts` | The lowercased TLD of a main record (`hierarchy6`), or `null`. |
| `getMainTypologyId(tld)` | `ontology/ontology_write.ts` | The TLD's typology id (defaults to `15`, "others"), or `null` if no main record. |
| `getMainNameData(tld)` | `ontology/ontology_write.ts` | The TLD's full name/term data (all language translations), or `null`. |
| tree-boot active elements | `area/tree.ts` | The active-hierarchies/ontologies projection consumed by the thesaurus/ontology tree areas. |

### Ontology lifecycle (create / rebuild / delete a TLD)

| function | module | purpose |
| --- | --- | --- |
| `createMainSection(fileItem, userId?)` | `ontology/ontology_write.ts` | Mint the `matrix_ontology_main` (`ontology35`) record of a TLD that has none (refused when one exists): active (`hierarchy4`) yes, active-in-thesaurus (`hierarchy125`) yes only for `dd`, language (`hierarchy8`) = the `lg1` record of the structure language (resolved, never a fixed id), project filter `dd153`/1, name, TLD, target section, typology, declared dependencies (`hierarchy60`). Returns the new `section_id`. |
| `syncMainSectionFromDefinition(fileItem, userId?)` | `ontology/ontology_write.ts` | The IMPORT door (package install, ontology update, seed compile). Creates when missing; on an existing record writes only `hierarchy5` / `hierarchy9` / `hierarchy60` from the definition (each only when stated), switches `hierarchy4` on for a core TLD only, and re-applies the `hierarchy125` / `hierarchy8` rules — the project filter and every other key are the installation's. |
| `ensureMainSection(fileItem, userId?)` | `ontology/ontology_write.ts` | Create-if-missing, otherwise no write — the rebuild and provisioning doors build `<tld>0` from what the record holds. |
| `createDdOntologyRootNode(fileItem, userId?)` | `ontology/ontology_write.ts` | Create/UPSERT the `dd_ontology` node that *represents the ontology section itself* (`<tld>0`) so the TLD appears in the tree/menu. Returns the tipo. |
| `createParentGrouper(parentGroup, tld, typologyId, userId?, {register?})` | `ontology/ontology_write.ts` | Ensure the grouper node that organizes a TLD under its typology in the menu exists (creating the mandatory main grouper in matrix on the fly during a partial bootstrap). Returns the grouper tipo. A grouper TLD with no registry record yet (`hierarchytype` and `hierarchymtype` on most installations: they are not core and no ontology declares them, so an update does not import them) is registered with the master's definition of it — typology and name, from the ontology release this engine ships — and only a TLD that release does not define falls back to typology 14 (Core) and generic labels; a missing root is then planted under its registry record's typology. `register: false` writes only the typology record and its node, not the grouper TLD's own registry row and root. |
| `ensureReferencedGrouperRecords(tld, userId?)` | `ontology/ontology_write.ts` | For a grouper TLD (`ontologytype`, `hierarchytype`, `hierarchymtype`): re-make every typology record that something still hangs under (a record's parent locator, a `<tld>0` root's parent) but that no longer exists. The ontology update calls it after importing a grouper package, whose import replaces the whole grouper section and so wipes the groupers this installation created for typologies the release does not ship; without it the update's orphan sweep would delete those grouper nodes. Returns the re-made typology ids. |
| `deleteOntologyMain(sectionTipo, sectionId, deleteRecord)` | `ontology/ontology_delete.ts` | Cascade-delete a whole TLD, but **trigger-based**: it fires when a `hierarchy1`/`ontology35` registry record is deleted. Per record, in order: purges every `dd_ontology` node of the TLD (parameterized, refusing on an empty/unsafe TLD), deletes the TLD's `ontology35` registry record (unless it is the caller), every node record of the `<tld>0` section, and last the caller's own registry record (each through the normal per-record delete pipeline, Time Machine included). One transaction: any failure rolls the whole cascade back and is re-thrown. Single-record form of `deleteOntologyMains(sectionTipo, sectionIds, deleteRecord)`, the form the delete door uses: every listed record in the SAME transaction, all rows locked and every record admitted before the first write, so a failure on any record rolls back all of them. Lock order: `hierarchy1` callers' rows (ascending id, TLD read under the lock) → per TLD (ascending) its `<tld>0` rows, then its `ontology35` rows → the projection lock. An `ontology35` caller's own row is one of those `ontology35` rows, so its TLD is read unlocked and re-read under the lock (moved → retried, then `resource.conflict`). |

### Import, export and version update

| function | module | purpose |
| --- | --- | --- |
| `getActiveOntologies(...)` | `ontology/data_io.ts` | The active-ontologies census: every `matrix_ontology_main` record with its UI metadata. Backs the `get_ontologies` action of `tool_ontology_parser`. |
| `exportToFile(tld)` | `ontology/data_io.ts` | Export one TLD's ontology to a file (forks its own `psql \copy … TO PROGRAM 'gzip'`). Driven by the `export_ontologies` pipeline (`tools/tool_ontology_parser/server/`), which also refreshes the ontology info, the private lists and the LLM map. The per-TLD exports are independent, so the pipeline runs them **bounded-parallel** (≤ `EXPORT_CONCURRENCY`) rather than one at a time. |
| `exportPrivateListsToFile()` · `exportLlmMap()` · `exportOntologyInfo()` | `ontology/data_io.ts` | The three companion exports of the same pipeline. |
| `importOntologyFile(...)` · `importPrivateListsFile(...)` | `ontology/data_io_import.ts` | Import a downloaded ontology / private-lists file. Enforces hard caps (max file size, max decompressed size, decompression ratio, manifest file count) and a confined destination path. |
| `checkRemoteServer(server)` · `downloadRemoteOntologyFile(...)` | `ontology/data_io_import.ts` | Preflight and fetch an ontology file from a shared-ontology master. TLS verification is asserted on. |
| `updateOntology(options)` | `ontology/ontology_update.ts` | The update orchestrator: download per file → per-TLD import → `dd_ontology` reindex per TLD → schema snapshot → cache purge. Everything is staged and validated **before** the first destructive statement; a per-table snapshot is taken before import and auto-restored on failure; each file's load is one transaction, so the update is all-or-nothing. |
| `buildRecoveryVersionFile(...)` · `restoreDdOntologyRecoveryFromFile(...)` | `ontology/recovery_file.ts` | Build (and restore) the compressed `dd_ontology` recovery slice, `<private>/db/dd_ontology_recovery.sql.gz` (`DEDALO_ONTOLOGY_RECOVERY_PATH`). This restore recreates a `dd_ontology_recovery` table and does **not** touch `dd_ontology`. |
| `restoreAndSwapRecoverySlice(...)` | `ontology/recovery_file.ts` | The repair of a damaged ontology: restore the slice and put its rows into `dd_ontology`, all under one lock. The replacement is one transaction: if it fails, `dd_ontology` stays as it was. Behind `scripts/ontology_recover.ts`: see [recovery mode](../../administration/recovery_mode.md). |

### Cache invalidation

| function | module | purpose |
| --- | --- | --- |
| `clearOntologyDerivedCaches()` | `ontology/cache_invalidation.ts` | The single invalidation hub: called by every `dd_ontology` write, it fans out to every registered cache-owning module. |
| (cache size cap) | `ontology/resolver.ts` | `MAX_CACHE_ENTRIES = 10000` on the node cache, oldest entries dropped first, so a long-lived process cannot grow the cache without bound. |

## How it fits with the rest of Dédalo

The write/compile layer described here is the write half of a clear split with
the read half, `resolver.ts`:

- **`src/core/ontology/resolver.ts`** is the runtime, read-only,
  request-agnostic cached registry over `dd_ontology`. It is what
  `section/read.ts`, the relations engines, `request_config`, `search`, etc.
  call to learn a node's model, translatable flag, parent, relations and
  matrix table — e.g. `getModelByTipo()`, `getTranslatableByTipo()`,
  `getMatrixTableFromTipo()`, `getComponentFilterTipo()`,
  `getRecursiveChildrenTipos()`, `getTermByTipo()`. The write layer *produces*
  the rows those functions read (via `upsertDdOntologyNode()`), and itself
  calls `getModelByTipo()` / `getMatrixTableFromTipo()` while parsing.
- **`src/core/db/dd_ontology.ts`** provides the low-level `dd_ontology`
  operations the write layer leans on: `getActiveTlds()` / `deleteTldNodes()`,
  and the write doors `upsertDdOntologyNode()` / `updateDdOntologyColumns()`,
  which refuse a node whose identifiers break the grammar
  (`ontology.invalid_node`) before any SQL. The same grammar is enforced by six
  CHECK constraints on the table — see
  [the identifier grammar](../system/db.md#the-identifier-grammar). There is no
  backup table: a rebuild is one transaction.
- **Import/export** moves *shared* ontologies between installations as files
  (`data_io.ts` / `data_io_import.ts`), driven by the developer-only
  `tool_ontology_parser` (actions `get_ontologies`, `inspect_ontologies`,
  `repair_tlds`, `regenerate_ontologies`, `export_ontologies`).
- **Sections & components** — the editable ontology is just ordinary records,
  so it is created/read/deleted through the same section/matrix machinery as
  any other data (`src/core/section/record/create_record.ts`, the section read
  engine, the delete pipeline).
- **Thesaurus / tree** — the tree-boot `root_terms` projection
  (`src/core/area/tree.ts`) and `syncOrderToDdOntology()` feed the
  thesaurus/ontology tree builders (see [`ts_object`](ts_object.md)).

## Examples

### Resolve a TLD's main metadata

```ts
import { getOntologyMainFromTld, getMainTypologyId, getMainNameData } from
  'src/core/ontology/ontology_write.ts';

const tld = 'oh';

const main = await getOntologyMainFromTld(tld); // {section_id} | null
if (main !== null) {
	const typologyId = await getMainTypologyId(tld); // e.g. 5
	const nameData = await getMainNameData(tld);     // [{lang, value}, ...] | null
}
```

### Build a node's tipo / term-id from a locator

```ts
import { getTermIdFromLocator } from 'src/core/ontology/parser.ts';

const tipo = await getTermIdFromLocator({ section_tipo: 'dd0', section_id: 55 });
// 'dd55' (null if unresolvable)
```

### Tear down a TLD (trigger-based, not a standalone call)

```ts
import { deleteOntologyMain } from 'src/core/ontology/ontology_delete.ts';

// fires as part of deleting the TLD's hierarchy1/ontology35 registry record
const outcome = await deleteOntologyMain('ontology35', mainSectionId, deleteRecord);
// outcome.ok === true on success; deletedNodes/deletedRecords counted.
// One transaction: a failure part-way rolls everything back and throws.
```

!!! warning "Compilation is a heavy, write-side operation"
    `setRecordsInDdOntology()` / `rebuildOntology()` rebuild
    `dd_ontology` rows by re-reading every definition field of every matched
    record. They are part of the ontology *update/rebuild* flow, not something
    to call in a normal request. Normal reads go through `resolver.ts`.

## Related

- [Ontology concept](index.md) — what the ontology is, TLDs, model/node, shared
  vs local ontologies.
- [request_config presets](request_config_presets.md) — the `request_config`
  carried in node `properties`.
- [Sections](../sections/index.md) · [`section` reference](../sections/section.md)
  — the records that store the editable ontology.
- [Components](../components/index.md) · [Base classes](../components/base_classes.md)
  — the component descriptors read while parsing a node.
- [Architecture overview](../architecture_overview.md) — "the ontology is the
  active schema", the abstraction layers and the request lifecycle.
- [Locator](../locator.md) — the pointer type used throughout node resolution.

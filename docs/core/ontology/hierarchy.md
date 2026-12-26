# hierarchy

> The machinery that manages the **`hierarchy` TLD**: the master records that describe each thesaurus/taxonomy tree, the *virtual sections* their terms live in, and the high-speed configuration lookups (main language, section map) that the tree depends on.

> See also: [Thesaurus & ontology tree](../thesaurus/index.md) · [Ontology](index.md) · [Sections](../sections/index.md) · [section_map resolver](section_map.md)

This page is the **module-level reference** for the `hierarchy` TLD's back-office
machinery. For the *conceptual* model — what a thesaurus tree is, how a term
stores its parent, descriptors/ND, how the client tree renders — read
[Thesaurus & ontology tree](../thesaurus/index.md) first; this document does not
repeat that material at length. It focuses on the real modules, their real
exports and the data they own.

## Role

The `hierarchy` TLD is the part of the ontology that defines **controlled
vocabularies**: toponymy, onomastic, thematic thesauri, material/technique
taxonomies, typology catalogues. Its machinery has three jobs, and each lives in
its own purpose-built module rather than in one shared object:

| job | module |
| --- | --- |
| **Materialise the term storage** (activate a hierarchy) | `src/core/ontology/hierarchy_provision.ts` — `generateVirtualSection()` |
| **Serve fast lookups** (main language, section_map) | `src/core/ts_object/term_resolver.ts` (private `getMainLang()`) + `src/core/ontology/section_map.ts` (`getSectionMap()`, `getSectionMapValue()`) |
| **Seed root terms** | `src/core/ontology/hierarchy_state.ts` — `ensureHierarchy()` (seeds/names the root) |

Two adjacent surfaces round it out:

| job | module |
| --- | --- |
| **Schema snapshot / diff** (at ontology-update time) | `src/core/ontology/ontology_update.ts` — `saveSimpleSchemaFile()` |
| **Status sync** ("active in thesaurus" → "active") | `src/core/area_maintenance/widgets/export_hierarchy.ts` |

Reading a `hierarchy1` master record has **no single reusable function**: each
caller queries `matrix_hierarchy_main` for exactly what it needs (the TLD→lang
lookup inside `getMainLang()`, the active-hierarchy sweep in the
`export_hierarchy` widget, the tree-boot projection in `src/core/area/tree.ts`).

## Responsibilities

- **Virtual sections** — `generateVirtualSection()`
  (`src/core/ontology/hierarchy_provision.ts`) generates the descriptor
  (`{tld}1`) and model (`{tld}2`) sections from a master record, wiring their
  `dd_ontology` nodes, parent groupers and the master record's target-section
  pointers, inside ONE transaction: any validation or write failure rolls the
  whole thing back. **User-permission grants ARE written**: the creating user's
  profile is granted level `2` over the two new sections and every element
  inside them (`setSectionPermissions()`,
  `src/core/security/section_permissions.ts`), or the hierarchy they just built
  would be invisible to them. A profile is shared, so every user of it gets the
  same access. **Root is the exception**: a hierarchy provisioned by root — which
  includes every one the installer sets up — grants nothing to anyone. Root needs
  no grant, and access for the other users is set in **Profiles**. Earlier
  versions did write that grant, to the profile root's user record names (in a stock
  installation the shared *User* profile), and the engine removes none of them: it
  cannot tell them from access an administrator gave. Maintenance → *Install
  hierarchies* lists the hierarchies that profile can edit, for an administrator to
  judge. A failed grant
  is **non-fatal**: provisioning is not rolled back, and `ensureHierarchy()`
  returns the failure in `warnings`.
- **Configuration lookups** — a thesaurus section's **main language**
  (`getMainLang()`, private to `term_resolver.ts`) and its **section_map**
  element tipos (`getSectionMap()` / `getSectionMapValue()`,
  `ontology/section_map.ts`), each with its own module-level cache.
- **Root terms** — `ensureHierarchy()` (`hierarchy_state.ts`) seeds and names
  the "General term" root a thesaurus shows at the top of a tree. It mints the
  root the tree hangs its children on, then names it after the hierarchy
  (fill-only — an existing name is never overwritten).
- **Schema diffing** — `saveSimpleSchemaFile()`
  (`src/core/ontology/ontology_update.ts`) writes an **additions-only** diff of
  the section→children schema under `<private>/backups/ontology/changes/`, as
  part of the ontology update flow. Only a filesystem failure fails it; the diff
  itself always succeeds.
- **Export** — the `export_hierarchy` widget
  (`src/core/area_maintenance/widgets/export_hierarchy.ts`) dumps an explicit
  list of section tipos. Each one must be the `hierarchy53` or `hierarchy58`
  section of an active `hierarchy1` row; the core `lg` is refused. It also
  writes the `hierarchy.json` manifest, which comes from the census in
  `src/core/ontology/hierarchy_census.ts`, into `install/import/hierarchy/`.
- **Status sync** — the widget's `sync_hierarchy_active_status` action
  propagates "Active in thesaurus" (`hierarchy125`) to "Active" (`hierarchy4`),
  deactivating hierarchies not in the thesaurus (the 'People'/`rsc197` hierarchy
  exempted), writing through the standard component save path (Time Machine row
  included).

## Key concepts

### Master record vs virtual sections

A hierarchy lives in **two layers**:

| layer | where | what it holds |
| --- | --- | --- |
| **Master record** | section `hierarchy1`, table `matrix_hierarchy_main` | The definition of one tree: tld (`hierarchy6`), name (`hierarchy5`), main lang (`hierarchy8`), typology (`hierarchy9`), active flag (`hierarchy4`), source real section (`hierarchy109`), target sections (`hierarchy53` / `hierarchy58`) and the root-term portals (`hierarchy45` / `hierarchy59`). |
| **Term sections** | the *virtual* sections `{tld}1` (descriptors) and `{tld}2` (model) | The actual vocabulary records (`es1_5`, `es2_3`, …), each with its term value, descriptor/indexable flags and parent locator. |

The two layers are connected by `generateVirtualSection()`
(`src/core/ontology/hierarchy_provision.ts`): it reads the master record and
validates it — active flag, tld, source real section, typology, name, in that
order — then creates the two virtual sections plus their ontology nodes inside
one transaction. The virtual sections **contain no components of their own**:
they inherit their entire definition from a real section (`hierarchy20`) through
the section virtual-resolution mechanism.

### The hierarchy tipos it depends on

The named tipo constants live in a single source of truth,
`src/core/ontology/ontology_tipos.ts`. The load-bearing ones:

| constant | tipo | meaning |
| --- | --- | --- |
| `HIERARCHY_MAIN_SECTION` | `hierarchy1` | the master section |
| `HIERARCHY_ACTIVE` | `hierarchy4` | "Active" si/no flag of the master record |
| `HIERARCHY_TERM` | `hierarchy5` | master record name |
| `HIERARCHY_TLD` | `hierarchy6` | the tld (e.g. `es`) that seeds the virtual-section tipos |
| `HIERARCHY_LANG` | `hierarchy8` | the tree's main language locator |
| `HIERARCHY_TYPOLOGY` | `hierarchy9` | typology (thematic / toponymy / …) |
| `HIERARCHY_TARGET_SECTION` | `hierarchy53` | the descriptor target section (`{tld}1`) |
| `HIERARCHY_TARGET_SECTION_MODEL` | `hierarchy58` | the model target section (`{tld}2`) |
| `HIERARCHY_GENERAL_TERM` | `hierarchy45` | "General term" root-term portal |
| `HIERARCHY_GENERAL_TERM_MODEL` | `hierarchy59` | "General term model" root-term portal |
| `HIERARCHY_SOURCE_REAL_SECTION` | `hierarchy109` | the real section the virtual sections inherit from |
| `HIERARCHY_ACTIVE_IN_THESAURUS` | `hierarchy125` | "Active in thesaurus" flag, swept by the status-sync widget action |

!!! note "Children are portals, not relation_children"
    The "General term" root is a `component_portal`
    (`hierarchy45`/`hierarchy59`), not a `component_relation_children`.
    `ensureHierarchy()` (`hierarchy_state.ts`) writes the portal link locator directly.

### Module-level state

There is no single object holding config or caches; each module owns its own:

| cache | module | purpose |
| --- | --- | --- |
| `mainLangCache` | `ts_object/term_resolver.ts` | `section_tipo → 'lg-xxx'` main-language cache (bounded only by the invalidation hub's full flush — no size cap). |
| `sectionMapCache` | `ontology/section_map.ts` | `section_tipo → section_map properties` cache. |
| `termByLocatorCache` | `ts_object/term_resolver.ts` | The resolved-term cache, bounded to 1000 entries; on overflow the **whole cache is dropped** (an O(1) eviction, not an LRU trim). |

The active-hierarchies list is not cached beyond the request: the closest thing
to one is the tree-boot projection in `src/core/area/tree.ts`.

## Instantiation & lifecycle

Nothing to instantiate — every entry point is a plain exported `async
function`. The "lifecycle" that matters is cache invalidation, which is
automatic (see below), not something you call:

```ts
import { generateVirtualSection } from
  'src/core/ontology/hierarchy_provision.ts';
import { getSectionMapValue } from 'src/core/ontology/section_map.ts';

// Activate a hierarchy: create its {tld}1/{tld}2 virtual sections.
const response = await generateVirtualSection({ section_id: 3, section_tipo: 'hierarchy1' });
// response = { ok, msg, errors } — an internal outcome object, never a wire body

// Resolve the 'term' element tipo of a thesaurus section (scope chain
// main → thesaurus → relation_list).
const termTipo = await getSectionMapValue('es1', 'thesaurus', 'term');
```

### Cache invalidation

One long-lived process serves every request, so these caches must be dropped
when the ontology changes. That happens **structurally**: each of them registers
its clear function with `clearOntologyDerivedCaches()`
(`src/core/ontology/cache_invalidation.ts`) — the single chokepoint every
`dd_ontology` write fans out to. `termByLocatorCache` additionally exposes a
targeted `invalidateNode()` eviction the tree calls directly after a mutation,
so a node edit does not wait for an ontology write.

## Public API

### Hierarchy state — the one entry point

A usable hierarchy has to satisfy ten conditions at once (record, tld, typology, source
section, the two flags, the ontology, the target sections and the two general-term roots).
`ontology/hierarchy_state.ts` owns that invariant: it is the **single source of truth for
whether a hierarchy works, and the single writer that makes it so**. Everything else —
the install-time activation, the `tool_hierarchy` button, a repair script — goes through it.

| function | module | purpose |
| --- | --- | --- |
| `inspectHierarchy(sectionId)` | `ontology/hierarchy_state.ts` | **Pure read.** Returns `{tld, typology, usable, checks:[{id, label, ok, detail}]}` — every condition with a pass/fail and *what is actually there* (`DANGLING → al1/1 does not exist`). Safe to call on every render; `tool_hierarchy` paints its status panel from it. |
| `ensureHierarchy(sectionId, userId, options?)` | `ontology/hierarchy_state.ts` | **Idempotent converge.** Creates only what is missing and returns the post-write state plus `applied[]` (empty on a healthy record → *"Already consistent — nothing to do"*). Never deletes. `options.activate` (default `true`) flags the hierarchy; `options.activeInThesaurus` sets `hierarchy125`. Runs as ONE transaction that first locks the registry record (`FOR NO KEY UPDATE`), so two concurrent runs on the same registry record wait for each other. Before it looks for a root term, it also locks the TARGET section: a transaction advisory lock on that section, then the section's counter row (`FOR UPDATE`). So two registry records that declare the same target section never both mint a root (the second waits and links the first one's), and a create in flight in that section commits first and is linked instead of a second root being minted. One case is left open: the very first record ever created in a section (it has no counter row yet to wait on) racing an ensure can still leave two parentless records. |
| `rebuildHierarchy(sectionId, userId, deleteRecord, options?)` | `ontology/hierarchy_state.ts` | Ontology teardown **from scratch + ensure**, in ONE transaction, only for an OWNED hierarchy (`classifyHierarchyRebuild`; otherwise `ontology.teardown_refused` + `reason`, nothing written). The `<tld>1` **terms are never touched** — only the `dd_ontology` nodes, the ontology-main row and the `<tld>0` node records — so the surviving root is re-linked afterwards; a failed re-provisioning rolls the teardown back. |
| `classifyHierarchyRebuild(sectionId)` | `ontology/hierarchy_state.ts` | **Pure read.** `{allowed, reason, tld, detail}` — may *Force to create* run here? Refuses `core` (core or `test` TLD), `not_sole_declarer`, `root_only` (rooted at a defined section), `ontology_package`, `invalid_source`. Read from the stored `dd_ontology` shape, never from `hierarchy109`/`hierarchy53` alone. |
| `inspectAllHierarchies()` | `ontology/hierarchy_state.ts` | Every `hierarchy1` record's state — the maintenance overview ("which of my hierarchies are broken, and why"). |

!!! danger "One writer, on purpose"
    `generateVirtualSection` may only be called from `hierarchy_state.ts`, and a
    general-term locator may only be **written** there. This is enforced by
    `test/unit/hierarchy_single_writer_tripwire.test.ts`. The rule exists because the
    previous design had three writers — the tool, the installer and the ontology-main
    writer — each establishing a *different subset* of the same invariant and none of them
    checking the end state, which is how a hierarchy ended up with an ontology, an active
    flag, and a general-term locator pointing at a record that was never created.

### Virtual section generation (internal to the above)

| function | module | purpose |
| --- | --- | --- |
| `generateVirtualSection(options)` | `ontology/hierarchy_provision.ts` | Validates the master record (active / tld / source-section / typology / name, in that order; the typology must be an existing `hierarchy13` record within the grouper sections' explicit-id headroom, because it becomes their record id), then — inside **one transaction** — provisions the descriptor + model virtual sections, their `dd_ontology` nodes, parent groupers, and writes the master record's target-section pointers back. Grants the creating user's profile level `2` over both new sections (`setSectionPermissions()`); a failed grant is non-fatal. Refuses an already-provisioned tld (*"already generated"*), so a second run cannot collide on `matrix_ontology`'s unique key. Call it through `ensureHierarchy`, not directly. |
| *(inline)* `` `${tld}1` `` / `` `${tld}2` `` | `ontology/hierarchy_provision.ts` | The descriptor / model section tipos are pure string concatenation from the TLD — not exposed as named helpers. |

### Configuration lookups (the hot path)

| function | module | purpose |
| --- | --- | --- |
| `getMainLang(sectionTipo)` *(private)* | `ts_object/term_resolver.ts` | Fixed `'lg-eng'` for `lg1`; otherwise a `matrix_hierarchy_main` jsonpath lookup of `hierarchy6`→`hierarchy8`, converted to `lg-xxx` via the lang record's ISO code, with a per-section fallback tail (`es1 → lg-spa`, `hierarchy1 → the configured data lang`, else `lg-eng`). **Not exported** — only reachable through `getTermByLocator()`/`getTermDataByLocator()`, which need it for the display-value fallback chain. |
| `getSectionMap(sectionTipo)` | `ontology/section_map.ts` | Returns the `section_map` element's `properties`, resolving to the real section when a virtual one has none. Cached. |
| `getSectionMapValue(sectionTipo, scope, key)` | `ontology/section_map.ts` | Per-key scope-chain walk (`main → thesaurus → relation_list`, `SCOPE_FALLBACK`). |

### Root terms

The root term (`hierarchy45`, and `hierarchy59` for models) is the node every other term in
the hierarchy descends from. Without it the tree has nothing to hang children on and the
hierarchy is unusable — so `ensureHierarchy` maintains it, following two rules:

**Ask whether the target EXISTS, never whether the locator is SET.** A definition record can
carry a general-term locator pointing at a record that was never created — the seed ships
exactly that on most hierarchy records, pointing at `<tld>1`/1, which does not exist until
that TLD's thesaurus is imported. A locator whose target is missing is treated as **absent**,
and the root is created.

**Resolve or create; never assume an id.** Every stored locator whose target exists is kept
(and re-stamped to the canonical shape) — a general term may hold several roots; only the
locators that dangle, point outside the section or repeat a record are dropped, and each one
dropped is named in the outcome. When no locator is valid:

- the section is **empty** → a root is created, with whatever id the counter allocates;
- exactly **one** record of the section has no parent (an imported thesaurus) → that record is
  linked as the root;
- **several** records have no parent, or **none** has (every record hangs under another) →
  nothing is written, and the *General term* check reports **root ambiguous** — link the right
  record in the hierarchy's *General term* field yourself. A record's id says nothing about
  its place in the tree, so the engine does not guess.
- **the import's exception** — when a thesaurus is *imported* (Maintenance › Install
  hierarchies, or the installer) and its section holds **several** records with no parent,
  record **1** is linked as the root, provided it exists and has no parent itself (`<tld>1/1`
  for the general term, `<tld>2/1` for the model). Shipped thesauri keep their root term at
  record 1. The import succeeds with a **warning** that names the hierarchy and says the root
  was ambiguous: review it. Repairing a hierarchy never applies this exception.

A created root is **named after the hierarchy** (`hierarchy5`, every language item it holds),
because an unnamed root renders as an empty row at the top of the tree. The term component is
read from the target section's `section_map` — `hierarchy52` declares
`{thesaurus: {term: 'hierarchy25', model: 'hierarchy27', …}}` — and **never hard-coded**: a
hierarchy built on a real section other than `hierarchy20` names a different component, and
`getSectionMap()` already resolves a virtual section to its real one. When the map lists
several term components, the first one is used. Only a text component stored in the `string`
column can carry the name; any other model is reported and left untouched. Naming is **fill-only**:
an existing term (imported, or edited by a curator) is never overwritten, which is also what
makes it safe to run on every `ensureHierarchy` and lets it backfill roots created earlier.

A hierarchy may declare (`hierarchy53` / `hierarchy58`) a section that is **not its own**
provisioned one. Such a section is looked into **with the rights of the user who asked**
(the tool's *Inspect*, a repair, a reconcile from Maintenance): its records are probed in that
user's record scope, and a user who may not read the section gets *not inspected* — no record
id is shown, nothing is linked, dropped or named. A stored root the user cannot see is reported
*not a record you can see* and left as it is. When the root is not set, *which* record becomes
it is always decided over the **whole** section, never over the part the user sees: a user acts
only on an empty section (a new root, under their create grant) or on a single root they can see;
otherwise they are told *the root … is not set — an administrator must link it*, the same words
whatever they cannot see, and nothing changes. Naming such a root needs that user's **write**
grant (level 2); with read only, the root is linked and left unnamed. A global admin and the
system (install, update) see everything. The reconcile's *apply* writes as the user who pressed
it and is refused without one.

### Schema diffing (ontology updates)

| function | module | purpose |
| --- | --- | --- |
| `saveSimpleSchemaFile(oldSchema, newSchema, dirPath?)` | `ontology/ontology_update.ts` | Additions-only diff of the section→children schema, written as `simple_schema_changes_<timestamp>.json` under `<private>/backups/ontology/changes/`. Only a filesystem failure fails it. |

### Export & status (the `export_hierarchy` widget)

| action | module | purpose |
| --- | --- | --- |
| `sync_hierarchy_active_status` | `area_maintenance/widgets/export_hierarchy.ts` | Deactivates every active hierarchy whose "active in thesaurus" flag is not yes (People/`rsc197` exempt), writing through the standard component save path as the user who pressed it (Time Machine row included; refused with no user). |
| `export_hierarchy` | `area_maintenance/widgets/export_hierarchy.ts` | Dumps the listed section tipos (each the `hierarchy53`/`hierarchy58` section of an ACTIVE hierarchy; `lg` refused) to `<tipo>.copy.gz` in `install/import/hierarchy/`. One error line per refused tipo. |
| `export_hierarchy_json` | `area_maintenance/widgets/export_hierarchy.ts` | Writes `install/import/hierarchy/hierarchy.json`: the census of the active registry (`ontology/hierarchy_census.ts`) plus the sha256 of the data files present. The installer reads this manifest. |

## How it fits with the rest of Dédalo

The modules on this page are the *definition/config* layer for thesaurus
trees; the rendering, mutation and resolution layers sit around them:

- **[Thesaurus & ontology tree](../thesaurus/index.md)** — the conceptual
  model and the runtime tree (`ts_object`, `area_thesaurus`/`area_ontology`,
  `dd_ts_api`). The tree calls `getMainLang()`/`getSectionMap()` constantly;
  it builds nodes from the virtual sections `generateVirtualSection()`
  created. **These modules define the tree; `ts_object` draws it.**
- **[Sections](../sections/index.md)** — the descriptor/model sections
  (`es1`, `es2`, …) are **virtual sections** resolved by the section engine;
  their term records are ordinary section records.
  `generateVirtualSection()` uses `createSectionRecord()`
  (`src/core/section/record/create_record.ts`) to create them.
- **`section_map`** — `getSectionMapValue()` / `getSectionMap()`
  (`ontology/section_map.ts`) drive term/children-tipo resolution with the
  scope chain `main → thesaurus → relation_list`; see the
  [section_map resolver](section_map.md) page.
- **[Ontology](index.md)** — `hierarchy_provision.ts` calls into the write
  layer's `ensureMainSection()`, `createDdOntologyRootNode()`,
  `createParentGrouper()` and `insertDdOntologyRecord()`
  (`ontology/ontology_write.ts`) when materialising virtual sections.
- **Components** — terms are read/written through the same matrix
  read/write primitives as any other component data:
  `component_relation_parent` (`hierarchy36` / `dd47`) stores a term's parent,
  and the root "General term" is a `component_portal`
  (`hierarchy45`/`hierarchy59`). See
  [component_relation_parent](../components/component_relation_parent.md),
  [component_relation_children](../components/component_relation_children.md),
  [component_portal](../components/component_portal.md).
- **Term resolution** — display values for a term locator are resolved by
  `getTermByLocator()`/`getTermDataByLocator()` (`ts_object/term_resolver.ts`),
  not by anything on this page.

## Examples

### Resolve a thesaurus section's working language and a term

```ts
import { getTermByLocator } from 'src/core/ts_object/term_resolver.ts';

// getMainLang() itself is private — reached only through the term resolver,
// which falls back to it when the requested language has no value.
const label = await getTermByLocator({ section_tipo: 'es1', section_id: 42 }, 'lg-eng');
```

### Resolve the section_map's 'term' element tipo

```ts
import { getSectionMapValue } from 'src/core/ontology/section_map.ts';

const termTipo = await getSectionMapValue('es1', 'thesaurus', 'term'); // e.g. 'es16'
```

### Ask why a hierarchy is broken (read-only)

```ts
import { inspectHierarchy } from 'src/core/ontology/hierarchy_state.ts';

const state = await inspectHierarchy(3); // the master (hierarchy1) record id
// state.usable === false
// state.checks:
//   ✓ Active            Yes
//   ✓ Ontology          al0, al1, al2 + 2 node record(s)
//   ✗ General term      DANGLING → al1/1 does not exist
```

### Make it usable

```ts
import { ensureHierarchy } from 'src/core/ontology/hierarchy_state.ts';

const outcome = await ensureHierarchy(3, userId);
// outcome.ok      → true   (internal outcome, never a wire body)
// outcome.msg     → "Hierarchy 'al' is ready"
// outcome.applied → [
//   "provisioned the ontology (al0, al1, al2)",
//   "hierarchy45: created the root al1/1",
//   "hierarchy45: named the root al1/1 after the hierarchy"
// ]
// outcome.state   → the post-write checklist (all ✓)

// Idempotent: running it again reports "Already consistent — nothing to do",
// with applied === [].
```

!!! warning "ensureHierarchy() is a heavy, ordered mutation — but it never deletes"
    It may create ontology nodes, two section records, parent groupers and a root term,
    and it writes `dd_ontology`. The whole converge runs inside one transaction, with the
    registry record locked first: a thrown failure mid-sequence rolls the whole thing back,
    and a second run on the same hierarchy waits for the first to finish. Treat it as an activation/repair action (it is
    what the *hierarchy tool* button triggers), not a per-request helper. It validates the
    master record **before** writing anything, and refuses rather than papering over an
    operator error — a `hierarchy109` naming a section that does not exist is reported, not
    silently rewritten. To *rebuild* a broken ontology, use `rebuildHierarchy()`; that is
    the only path that deletes anything, it refuses a hierarchy that does not own its TLD,
    and even then the thesaurus terms survive. A **root-only** hierarchy — one whose
    `hierarchy53` names a defined section outside its own `<tld>1`/`<tld>2` — is never
    provisioned: its `ontology` check asks only that the declared sections exist. With
    `hierarchy58` unset it has no model section and no model root (`hierarchy59`); a set
    `hierarchy58` that names no section is still reported.

## Related

- [Thesaurus & ontology tree](../thesaurus/index.md) — the conceptual tree, its
  storage model and the `ts_object` runtime/client.
- [Ontology](index.md) — the active schema and the
  [build layer](ontology_write.md) `hierarchy_provision.ts` calls into.
- [Sections](../sections/index.md) · [`section`](../sections/section.md) — the
  virtual-section mechanism.
- [section_map resolver](section_map.md) — the scope/term resolver the tree
  leans on.
- [component_relation_parent](../components/component_relation_parent.md) ·
  [component_relation_children](../components/component_relation_children.md) ·
  [component_portal](../components/component_portal.md) — the components that
  store a term's parent, compute its children and hold the root term.
- [Locator](../locator.md) — the pointer type used for parent / root-term links.
- [Architecture overview](../architecture_overview.md) — where the `hierarchy`
  TLD sits in the matrix/ontology model.

# Add a section

> **Goal:** create a new kind of record (a "table") in Dédalo by authoring ontology nodes — usually with **no code at all**.

A section is the Dédalo equivalent of an SQL table, but it is **not** a physical
table: it is an ontology node with `model: "section"` plus the generic
section-read engine (`src/core/section/read.ts`, `readSection`) that reads,
writes, relates and renders the records that belong to it. There is **no
per-section module** — the horizontal engine handles every section by its
ontology definition. Adding a section therefore means **authoring nodes**, not
writing code.

Before you start, read the concept and reference pages this guide builds on — it
does not repeat them:

- [Sections concept](../../core/sections/index.md) — the `matrix` table model, typed-JSONB storage, and the `section` / `sections` / `section_record` family.
- [`section` reference](../../core/sections/section.md) — modes, the relations bag, children resolution.
- [Ontology authoring](../../core/ontology/authoring.md) — the node shape, the `properties` grammar, the regenerate (compile) step that makes an edit live.
- [request_config examples](../../core/request_config_examples.md) — copy-pasteable list and edit configs.

## When do you need this — ontology-only vs code

| You want to… | What to author | Need code? |
| --- | --- | --- |
| A new record type with standard fields, layout, search and lists | A `section` node + `component_*` children + grouper layout | **No** |
| Group fields into panels/tabs | `section_group` / `section_tab` grouper nodes | **No** |
| Choose the columns of the list | A `section_list` child node of the section | **No** |
| Replace the automatic edit form, its layout or pagination | `request_config` in the section node's `properties` (it then rules the list too) | **No** |
| Bespoke server logic on the section itself (custom record creation, a non-standard relations rule, a special save path) | A change in the section engine (`src/core/section/`) | **Yes** (very rare) |

The overwhelming majority of sections are **ontology-only**. Bespoke server
behavior is the last row — see [When engine code is warranted](#when-engine-code-is-warranted).
This is the same flow as the generic authoring procedure in
[Ontology authoring → Step-by-step](../../core/ontology/authoring.md#step-by-step-add-a-section-component-group-or-tool);
this page is the **section-specific** walk-through.

## Step-by-step

You author every node in the **Ontology area** (System administration →
Ontology). Each step below is one node or one field on a node.

### 1. Create the section node

Create a child record under the area that will contain the section, and set
(the area is also what puts the section in the menu, see
[step 6](#6-check-the-menu-and-grant-access)):

| field | value |
| --- | --- |
| `model` | `section` |
| `parent` | the container node (e.g. an area tipo); auto-set when you create under a node |
| `tld` | the two-or-more-letter TLD prefix (e.g. `rsc`) |
| `lg-*` term | the section's display label, per language |

The node's `tipo` is **TLD + the editable record's `section_id`** — a record
with `section_id = 197` under TLD `rsc` compiles to node `rsc197`. That numeric
suffix is exactly the `section_tipo` that ends up in the `matrix` table.

```json
{
  "tipo": "rsc197",
  "parent": "rsc203",
  "model": "section",
  "model_tipo": "dd6",
  "tld": "rsc",
  "lg-eng": "People", "lg-spa": "Personas", "lg-cat": "Persones"
}
```

### 2. Point the section at its physical table (`matrix_table`)

A section does not invent a table — the engine resolves one with
`getMatrixTableFromTipo()` (`src/core/ontology/resolver.ts`). That function reads
a **related term of model `matrix_table`** off the section node; its term value
*is* the physical table name. If you author no `matrix_table` relation it
**falls back to the shared `matrix` table**, which is the normal case for an
ordinary section. Relate the section to a `matrix_table` term only when its records
belong in **another record table that the engine already has**, for example
`matrix_activities`, `matrix_list` or `matrix_hierarchy`.

!!! warning "The list of tables is closed"
    The name must be one of the tables in `MATRIX_TABLE_ALLOWLIST`
    (`src/core/db/matrix.ts`; see [the matrix tables](../../core/system/db.md)).
    With any other name, every read and write of the section is refused with
    `ontology.invalid_node` ("is not a record table in this version"). No ontology
    edit can add a table: a new one needs a change in the engine and a database
    migration.

!!! note "Built-in exceptions"
    Two core sections short-circuit this lookup by tipo constant:
    the projects section → `matrix_projects` and the users section →
    `matrix_users` (the fixed cases in `getMatrixTableFromTipo()`). You do not
    author those.

### 3. Add the component children (the "columns")

A section's columns are its **component children**. Create each field as a node
whose:

- `parent` = the node that contains it: the section itself, or a
  `section_group` / `section_tab` of it from step 4.

Pick each component's `model` for what it stores — see
[Add a component](add_a_component.md) for the base-class decision and the full
component checklist. Literal components (e.g. `component_input_text`) store their
value in the record's typed JSONB columns; relation-bearing components
(e.g. `component_portal`) write [locators](../../core/locator.md) into the
record's `relation` column, keyed by the component's tipo, which the **section** owns (see
[Relations are section-owned](../../core/sections/index.md#relations-are-section-owned)).

```json
[
  { "tipo": "rsc85", "model": "component_input_text",
    "parent": "rsc197", "lg-eng": "Name" },
  { "tipo": "rsc86", "model": "component_input_text",
    "parent": "rsc197", "lg-eng": "Surname" }
]
```

At runtime the section-read engine walks the recursive children and filters them
by model (`emitDdoData` in `src/core/section/read.ts` dispatches each child by
its resolved `model`) — you never register them anywhere.

!!! tip "Record identity is automatic"
    Every section gets an implicit `component_section_id` that surfaces the
    record's `section_id`; you do not author the id field (it is emitted by the
    `component_section_id` short-circuit in `emitDdoData`). Parent/child links
    between records use `component_relation_parent` / `component_relation_children`
    component nodes when you need a hierarchy.

### 4. Group fields into panels and tabs (layout)

Layout is done with **grouper** models, which hold **no data** and produce no
tools — they exist purely to organise the form. The recognised groupers are
exactly (`GROUPER_MODELS` in `src/core/concepts/section.ts`):

```text
section_group · section_group_div · section_tab · tab
```

To add a panel, create a `section_group` (or `section_tab`) node under the
section, then make it the `parent` of your component children in place of the
section. They still belong to the section, which owns every node beneath it.
`parent_grouper` is not a field you author: the built context derives it from
`parent`. See [section_group](../../core/sections/section_group.md)
and [section_tab](../../core/sections/section_tab.md) for the grouper reference.

```json
[
  { "tipo": "rsc76", "model": "section_group",
    "parent": "rsc197", "lg-eng": "Identification" },

  { "tipo": "rsc85", "model": "component_input_text",
    "parent": "rsc76", "lg-eng": "Name" }
]
```

### 5. Add the list columns (a `section_list` node)

**The list needs its own node.** Create a child of the section with model
`section_list` and name the columns in it, in one of two ways:

- relate it to the components to show, in order (`relations`, the field
  `ontology10`); or
- give it a `source.request_config` (authored in `ontology17`) whose
  `show.ddo_map` names them: copy
  [Section List Configuration](../../core/request_config_examples.md#1-section-list-configuration).

Without a `section_list` child the list shows only the *Id* column. A virtual
section that has none uses the one of its real section.

**The edit form needs nothing.** It shows every component of the section, in
the panels of step 4.

!!! warning "A `request_config` on the section node rules both modes"
    A `source.request_config` in the **section node's** own `properties` replaces the
    automatic form **and** the `section_list`: the list and the edit form both show
    exactly its `ddo_map`. No key of it selects a mode. List columns written there
    leave the edit form with those few fields. Use it only when both must show
    the same elements, as in
    [Section Edit Configuration](../../core/request_config_examples.md#2-section-edit-configuration).

The runtime builder is `src/core/relations/request_config/`; see
[Ontology authoring → properties](../../core/ontology/authoring.md#source-request_config)
and [section_list](../../core/sections/section_list.md).

### 6. Check the menu and grant access

**The menu.** There is no menu node to create. The menu is built from the ontology:
it starts at the root areas and goes down by `parent` through the nodes of model
`area`, `section` and `section_tool`. So the section appears by itself when its
`parent` chain, from step 1, reaches a root area through such nodes. A section
placed elsewhere, directly under the TLD root for example, is not in the menu and is
reached only by its tipo. An installation can also hide it: see the areas and menu
settings in [Add an area](add_an_area.md#3-wire-it-into-the-menu-roster).

**The access.** A new section starts with no access for anybody but root: the profiles do not
know it. In each profile that needs it, open the *security access* field
(`dd774`) and give the section **and its components** a level: `1` to read,
`2` to edit. Without it the section is neither in the user's menu nor open to
them. See [Users and permissions](../../administration/users_and_permissions.md).
Do this after step 7: the section is not listed there until it is compiled.

### 7. Regenerate (compile) so the edit goes live

Edits live in the **editable** ontology layer; the runtime reads the compiled
flat `dd_ontology` table. Nothing is live until you **regenerate** the TLD — see
[Ontology authoring → How changes apply live](../../core/ontology/authoring.md#how-changes-apply-live).
After regenerating, open the section: `readSection` resolves the model and builds
the response from your nodes — no code deploy and no schema migration.

## Worked example — a "People" section

A minimal People section with two literal fields and one relation to
family units and a two-column list, stored in the shared `matrix` table (no
`matrix_table` relation authored). This mirrors the full
[worked example in the sections concept doc](../../core/sections/index.md#worked-example-a-people-section).

```json
[
  { "tipo": "rsc197", "model": "section", "parent": "rsc203",
    "model_tipo": "dd6", "tld": "rsc",
    "lg-eng": "People", "lg-spa": "Personas" },

  { "tipo": "rsc76", "model": "section_group",
    "parent": "rsc197", "lg-eng": "Identification" },

  { "tipo": "rsc85", "model": "component_input_text",
    "parent": "rsc76", "lg-eng": "Name" },

  { "tipo": "rsc86", "model": "component_input_text",
    "parent": "rsc76", "lg-eng": "Surname" },

  { "tipo": "rsc1435", "model": "component_portal",
    "parent": "rsc197", "lg-eng": "Family unit",
    "properties": {
      "source": { "mode": "external", "section_to_search": ["rsc424"] }
    } },

  { "tipo": "rsc199", "model": "section_list",
    "parent": "rsc197", "lg-eng": "List",
    "relations": [ { "tipo": "rsc85" }, { "tipo": "rsc86" } ] }
]
```

A saved record then lives in `matrix` as `(section_tipo = "rsc197", section_id = N)`
with the `rsc85`/`rsc86` values in its `string` column and the portal's locators
in `relation`, under `rsc1435` — no other wiring. Regenerate, grant it in the profiles, and the section is
fully usable: list, edit, search and the relations all come from the generic
section-read engine.

## When engine code is warranted

Almost never. There is **no per-section module** to hook. The generic engine
(`src/core/section/read.ts`, `src/core/section/record/`) handles every section by
its ontology definition, so a section that needs genuinely bespoke server
behavior (a non-standard record-creation rule, a special save path, a bespoke
relations policy) is expressed **in the engine**, keyed on the section tipo or
model. Behavior is horizontal, never per-model. Before reaching for engine code,
exhaust the node-authoring options above — the vast majority of sections need
none.

If you only need a *different storage shape per component*, that belongs in the
component (its `descriptor.ts` `column`), not in the section engine — see
[Add a component](add_a_component.md).

## Common pitfalls

- **Forgetting to regenerate.** The editable layer is not the runtime layer. An
  un-compiled section will not load. Always regenerate the TLD after editing.
- **Forgetting the `section_list` node, or writing the list columns on the section
  node.** Without the child the list shows only the *Id* column; on the section node
  the same columns also become the whole edit form ([step 5](#5-add-the-list-columns-a-section_list-node)).
- **Looking for `parent_grouper` in the node.** You author only `parent` (the
  section, or a `section_group` / `section_tab` of it). `parent_grouper` appears
  in the built context and follows from `parent`; see
  [Ontology authoring](../../core/ontology/authoring.md#the-ontology-node-json-shape).
- **Expecting a grouper to store data.** `section_group` / `section_group_div` /
  `section_tab` / `tab` are layout only — they hold no value and emit no tools.
- **Authoring a `matrix_table` relation you did not mean to.** Without it the
  section correctly defaults to the shared `matrix` table. Add it only for a
  section whose records belong in another of the engine's record tables; a name
  outside that list is refused.
- **Setting `model` to `section` on a node meant to be something else.** The
  section-read engine dispatches by the node's resolved model; a mismatched
  model routes the record into the wrong engine path (or refuses it), and
  `getMatrixTableFromTipo()` returns `null` for a non-section tipo — keep the
  model accurate.
- **Trying to change a shared node's `model` from a local override.** `model`
  and `is_model` are always read from the canonical node (see
  [Ontology authoring](../../core/ontology/authoring.md#step-by-step-add-a-section-component-group-or-tool)).

## Related

- [Sections concept](../../core/sections/index.md)
- [`section` reference](../../core/sections/section.md)
- [`section_record` reference](../../core/sections/section_record.md)
- [section_group](../../core/sections/section_group.md) · [section_tab](../../core/sections/section_tab.md) · [section_list](../../core/sections/section_list.md)
- [Ontology authoring](../../core/ontology/authoring.md)
- [request_config examples](../../core/request_config_examples.md)
- [Add a component](add_a_component.md)

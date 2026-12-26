# component_input_text

## Overview

```json
{
    "could_be_translatable" : true,
    "is_literal"            : true,
    "is_related"            : false,
    "is_media"              : false,
    "modes"                 : ["edit","list","tm","search"],
    "default_tools" : [
        "tool_lang",
        "tool_lang_multi",
        "tool_propagate_component_data",
        "tool_time_machine"
    ],
    "render_views" :[
        {
            "view" : "default | line | text | mini",
            "mode" : "edit | list"
        },
        {
            "view" : "colorpicker | print",
            "mode" : "edit"
        },
        {
            "view" : "ip",
            "mode" : "list"
        }
    ],
    "data"        : "array of items",
    "sample_data" : [
        {"id": 1, "lang": "lg-eng", "value": "Raspa jumps"},
        {"id": 2, "lang": "lg-eng", "value": "Raspa purrs"}
    ],
    "value"        : "array of strings",
    "sample_value" : ["Raspa jumps", "Raspa purrs"]
}
```

!!! note "Typology"
    `component_input_text` is a **literal-direct** component. It owns and controls its own value format, persists its data directly through its section, and never resolves a [locator](../locator.md) to another section. There is no per-model code: the shared "string-family" behaviour (`component_input_text`, `component_text_area`, `component_email`) is expressed as a declarative descriptor at `src/core/components/component_input_text/descriptor.ts` (`column: 'string'`, `classSupportsTranslation: true`), read generically by `src/core/resolve/component_data.ts` — the same module every other literal component resolves through.

!!! info "About `default_tools`"
    The list above is what a **translatable** instance receives in `context.tools` (verified from the model sample). When the component is instantiated as non-translatable, `tool_lang` / `tool_lang_multi` are not added; when `with_lang_versions` is enabled the transliteration tooling is kept. The toolbar is assembled from the model + ontology; it is not hardcoded.

## Definition

`component_input_text` is the basic single-line text field of Dédalo. It manages short, plain strings without format: the value does not support (and is not rendered as) HTML markup. For rich text or multi-paragraph content use [component_text_area](component_text_area.md) instead; for e-mail addresses use [component_email](component_email.md), which shares the same string base but adds address validation.

**Why it exists.** Most descriptive fields in a cultural-heritage catalogue are short literal strings: a title, an inventory number, a person's name, a place name, a numismatic legend, a measurement note. `component_input_text` is the default building block for all of them. It is data-owning (literal), so it reads and saves its own value without depending on any other ontology node, and it is multilingual by default, so the same field can hold a Spanish, English and German version of a title.

**When to use it.**

- Free short text the cataloguer types directly: *Title*, *Object name*, *Alternative name*, *Inventory number*, *Author note*.
- Codes and identifiers that are literal strings rather than relations: *Signature*, *Old catalogue code*, numismatic *Legend* (`[Ac]` style bracketed text is accepted).
- Values that need light client-side input shaping (regex `validation`), duplicate detection in the section (`unique`), or a colour value (`colorpicker` view).

**When not to use it.**

- Long, formatted or multi-paragraph text, or content with embedded tags / time codes -> use [component_text_area](component_text_area.md).
- A value that points at another record (a person, a place, a thesaurus term) -> use a related component such as [component_portal](component_portal.md) or [component_select](component_select.md).
- Numbers that need numeric ordering / formatting -> use [component_number](component_number.md). Dates -> [component_date](component_date.md).

## Data model

**Data:** `array of items`. Each item is an object `{id, value, lang?}`.

**Value:** `array` of `strings`, or `null`.

**Storage shape.** A component never touches the database; it reads and writes through its section, which stores the component data in the matrix `string` column, under the component's `tipo`. For `component_input_text` the persisted value is an **array of value items**, one per data entry. `value` carries the literal string and `id` is the per-item counter id; `lang` is the item's language, `lg-nolan` when the component is not translatable.

Translatable variant (one item per language version, ids paired across languages):

```json
[
    {"id": 1, "lang": "lg-eng", "value": "Raspa jumps"},
    {"id": 2, "lang": "lg-eng", "value": "Raspa purrs"},
    {"id": 1, "lang": "lg-spa", "value": "Raspa salta"},
    {"id": 2, "lang": "lg-spa", "value": "Raspa ronronea"}
]
```

When the component is instantiated, it only resolves the items for the language it was instantiated with (e.g. an instance in `lg-spa` exposes `Raspa salta` / `Raspa ronronea`). If that language is empty, `resolveComponentValue()` (`src/core/resolve/component_data.ts`) walks the same fallback hierarchy (main lang -> `lg-nolan` -> any other project lang) and the resolved values are surfaced as `data.fallback_value`.

Non-translatable variant (single language slot, `lg-nolan`):

```json
[
    {"id": 1, "lang": "lg-nolan", "value": "Augustus"}
]
```

Transliterated variant (`with_lang_versions: true`) — the main value lives in `lg-nolan` but other languages can be added through `tool_lang`:

```json
[
    {"id": 1, "lang": "lg-nolan", "value": "Augustus"},
    {"id": 1, "lang": "lg-spa",   "value": "Augusto"}
]
```

!!! note "Datum vs. API `entries`"
    The transmitted unit is a `{context, data}` datum (the JSON-API contract). `data` carries values only; in the API payload the value items are surfaced under `data.entries`, accompanied by `parent_tipo`, `parent_section_id`, `fallback_value` and (for transliterables) `transliterate_value`. `context` carries the description (`tipo`, `model`, `mode`, `lang`, `label`, `properties`, `permissions`, `tools`, `view`, `fields_separator`) and never the values. See the *dedalo-context-data-layers* skill for the full layering rules.

## Ontology instantiation

A `component_input_text` is created as an ontology node whose `model` is `component_input_text`. Its `parent` is the section (or grouper) it belongs to, and its `section_tipo` wires it into that section. The node also declares its label and translatability through the standard `lg-*` term + `is_translatable` ontology flags, which are read straight from the ontology node.

Node definition (shape):

```json
{
    "tipo"         : "oh16",
    "model"        : "component_input_text",
    "parent"       : "oh2",
    "section_tipo" : "oh1",
    "lg-eng"       : "Title",
    "lg-spa"       : "Título",
    "translatable" : true,
    "properties"   : { }
}
```

Realistic `properties` block for a mandatory, single-value title field with a colour swatch sibling:

```json
{
    "mandatory" : true,
    "css" : {
        ".wrapper_component": { "grid-column": "span 6" }
    }
}
```

`section_tipo` / `parent` tell the section which matrix column owns this component's data. There is no per-component save routine to call: `src/core/section/record/save_component.ts` (the one save engine, serving `dd_core_api` type `'component'`) reads/writes the component's item array straight from/to the resolved column and appends the Time Machine audit row. The section (matrix row) stays the single writer to the database — components never touch it directly.

## Properties & options

All properties are optional and live in the ontology node `properties` JSON. Verified names consumed by this component:

### with_lang_versions

- **Values:** `true` | `false` (default `false`).
- **Effect:** turns an otherwise non-translatable instance into a *transliterable* one. The main value stays in `lg-nolan`, but the component keeps `tool_lang` so other languages can be added (e.g. a personal name transliterated to other scripts). The render layer shows the transliteration in parentheses in list view and as a `transliterate_value` line in edit view, and it is the flag that lets exports emit all language versions in JSON. A save in a language (the component save, a CSV import cell, *Propagate component data*, *Update cache*) writes that language's version beside the `lg-nolan` base and never replaces the base (`effectiveSaveLang()`, `src/core/ontology/resolver.ts`).
- **Instance language:** a transliterable component runs in its `lg-nolan` base unless the caller explicitly asks for a language (the `tool_lang` target asks for the version it edits). The page's data language alone never moves it off the base, so the edit form and list cells always edit and show the base (`elementLang()`, `src/core/ontology/resolver.ts`).
- **`transliterate_value`:** every data item carries the stored items of the *other* language of the pair. A base instance gets the version in your current data language; a version instance gets the `lg-nolan` base. The value is `null` when the component holds no data and `[]` when the other language is empty. A component without `with_lang_versions` carries no such key.
- **Search, publication, writes:** a search clause without a language matches the base and every version. When published, each language gets its own version and falls back to the `lg-nolan` base when it has none. An assistant agent write (`dedalo_set_field`) with an explicit `lang` writes that version; without one it writes the base. A CSV cell keyed by language (`{"lg-nolan":["Augustus"],"lg-ell":["Αύγουστος"]}`) stores each version in its own language.
- **Example:** `test166` in the repo's `test` TLD (a `component_input_text` of the `test3` playground section) carries `{"with_lang_versions": true}`. Its contract is gated by `test/unit/with_lang_versions_native.test.ts`.

### unique

- **Values:** `true` | `false` (default `false`). The shipped ontologies also write it as an object, `{"check": true, …}`; any object turns the check on and its keys are not read.
- **Effect:** while the user types, the client looks for the same value in the other records of the section and shows an inline alert when it finds one. It is a soft warning (cached, debounced, repeated when the field is activated): it never stops a save.
- **Two warnings:**
    - **A record the user can open:** `find_equal()` searches the section as that user. The alert names the record and links to it.
    - **A record the user cannot open** (a project the user does not belong to): `find_hidden_equal()` asks the server, which looks in the whole section. The alert says "Already used in a record you cannot open" and nothing else: not which record, its project or how many there are. Who may ask, and what is answered: [`check_hidden_duplicate`](../../api/classes/dd_component_input_text_api.md).
- **What counts as the same:** the whole value, in any language. Accents are ignored; upper and lower case are not.
- **What it means for privacy:** a user who can edit the field can find out that a value exists in a record outside their projects. Do not set `unique` on a field whose values must stay unknown to them.
- **What it does not do:** imports and saves by other means are not checked. Do not rely on `unique` alone for a number that must not repeat.

### mandatory

- **Values:** `true` | `false` (default `false`).
- **Effect:** informs the user the field requires a value. An empty mandatory input gets a `mandatory` CSS class (highlighted); the class is toggled live as the user types. It is a UI signal, not a server-enforced constraint.

### validation

- **Values:** an object `{mode, regex, options, replace, process}`. Currently the only implemented `mode` is `"replace"`.
- **Effect:** client-side input shaping. On change, `validate()` builds `new RegExp(regex, options)` and runs `value.replace(regex, replace)`; an optional `process` names a String method to apply afterwards (e.g. `"toLowerCase"`). Used to strip or normalise characters as the user types.

```json
{
    "validation": {
        "mode"    : "replace",
        "regex"   : "[\\d\\s]",
        "options" : "g",
        "replace" : "",
        "process" : "toLowerCase"
    }
}
```

### records_separator

- **Values:** string (default `" | "`).
- **Effect:** the string used to join multiple value items when the component is flattened to a single string for grid display and flat-table export (used as the leaf segment separator for flat-output parity).

### has_dataframe

- **Values:** `true` | `false` (default `false`).
- **Effect:** marks the component as paired with a [component_dataframe](component_dataframe.md). When set, the TS section read (`src/core/section/read.ts`, the `has_dataframe` branch around the dataframe subdatum build) adds the paired frame items to the datum; the edit/list views (copied as-is) attach the dataframe control per value item via the shared `attach_item_dataframe()` glue. See the *dedalo-dataframe* skill.
- **Required for literals.** Unlike relation mains (which activate the dataframe from the slot ddo alone), a literal must carry this flag or the control never renders. The control also renders in **read-only** contexts — Time Machine previews and read-only users. For the full ontology setup (the slot node's target section + a coloured `role:"rating"` ddo) see [component_dataframe](component_dataframe.md) → "Worked example — uncertainty rating on a literal".

### multi_line *(deprecated)*

- **Values:** `true` | `false` (default `false`).
- **Effect:** when `true`, the edit view renders a `<textarea>` instead of an `<input>`. **Deprecated** — use [component_text_area](component_text_area.md) for multi-line content instead.

!!! note "Standard context properties"
    Like every component, `component_input_text` also honours the generic ontology context blocks carried into the datum `context`: `css` (style stamped on `.wrapper_component`), `request_config` (RQO) and `view` (the render view to use). These are not component-specific options. Any other custom key seen in production should be verified in the ontology.

## Render views & modes

Views are selected from `context.view` (default `default`) and dispatched by the per-mode render files. Verified from the source:

| View | edit | list / tm | search | Notes |
| --- | :---: | :---: | :---: | --- |
| `default` | yes | yes | (via search render) | Full wrapper: label, buttons, `content_data` with one `content_value` per item; one empty input is always forced for new entries. |
| `line` | yes | — | — | Same as default but without label (compact inline). |
| `text` | yes | yes | — | Plain `<span>` with the joined value, no chrome. |
| `mini` | yes | yes | — | Minimal `<span class="component_input_text_mini">`, used by service autocomplete. |
| `colorpicker` | yes | — | — | Pairs the text input with a native `<input type="color">`; the swatch and field stay in sync. |
| `print` | yes | — | — | Reuses the `default` view but forces read-only rendering (`permissions=1`) and tags the wrapper with `view_print`. |
| `ip` | — | yes | — | Renders the value as an IP and asynchronously resolves a country-flag link. Resolution is server-side and offline via the native GeoIP subsystem (`src/core/geoip`, the same-origin `dd_core_api::get_ip_country` action) against the openly-licensed DB-IP Country Lite database — no third-party browser request. Configured by `DEDALO_GEOIP_*`. |

Modes:

- **edit** — read/write a real record; supports add/remove of items, `unique` and `mandatory` UI, transliteration. Opening a record in edit never writes a value: a `dato_default` is written once, when the record is created (see [Ontology authoring](../ontology/authoring.md#dato_default-a-default-is-written-when-the-record-is-created)).
- **list / tm** — read-only listing; `tm` (Time Machine) reuses the list render. The listed value has one special case: in `tm` mode, on the users section, the root user (`section_id = -1`) resolves to `Root`.
- **search** — builds an SQO filter input; one text input per filter, with a language-behaviour checkbox for translatable components, and the `ontology7` TLD-split special case (a pasted/typed `rsc170` splits into `rsc` + `170`). Nothing is saved in search mode. Server-side the filter is turned into SQL by `src/core/search/builders/builder_string.ts` (shared by `component_input_text`, `component_text_area` and `component_email`), dispatched from `src/core/search/conform.ts`.

DOM (edit / default): `wrapper_component component_input_text <tipo> <mode>` -> `label`, `buttons`, `content_data` -> one or more `content_value` -> `input.input_value`.

## Import / export model

**Import.** The default import format is the multi-language JSON object (lang keys -> array of strings). The import (`conformInputText` in `src/core/tools/import_conform.ts`) accepts:

```json
{
    "lg-spa" : ["mi dato para importar", "Otro dato"],
    "lg-eng" : ["my import data", "Other data to import"]
}
```

It also accepts a v7 item array (`[{"value":"x"}]`), a single object item (`{"value":"x"}` — wrapped automatically), and a plain string (auto-wrapped). A cell that opens like Dédalo data (`{"`, `[{`, `["`) or ends in `"]` but does not parse is refused and reported as `IGNORED: malformed data <cell>`; the record keeps its value. Text in brackets is plain text, brackets kept: `[Ac]`, and also a cell of bare numbers such as `[1987]` or `[12, 14]`. To import a list, quote its texts: `["1987"]`. See [importing data](../../using/importing_data.md#alternative-formats-to-import-text).

**Export.** Flat display values (grid/export atoms) are produced by the generic cell resolver `resolveCellValue()` (`src/core/resolve/relation_list.ts`), consumed by `tools/tool_export/server/tool_export.ts`; it emits one leaf value per data item in the current language, falling back to `fallback_value` when the current language is empty. The exact atom-per-item / `cell_type` contract — one export atom per value item, `records_separator` as the leaf join — has not been independently verified for full parity in the TS export path; verify against `tool_export.ts` before relying on column-level details. See [exporting data](../../using/exporting_data.md).

## Notes

- **Observers / observables.** `events_subscription.js` ships with no active subscriptions for this component (the handlers are commented-out examples). Observer/observable wiring, when needed, is configured in the ontology `properties` like any other component (see the index page *Observers and observables* section). An observer whose `observe` entry has a `server` block is recomputed by the engine after every write; one with only a `client` block reacts in the browser. See [Observers](../system/observers.md).
- **Default tools.** A translatable instance exposes `tool_lang`, `tool_lang_multi`, `tool_propagate_component_data` and `tool_time_machine` in `context.tools`; the set narrows for non-translatable instances. Tools are read-only context.
- **Security.** A save needs write permission on the component and a real record (`section_id`). The server does not look at the request's `mode`, and no key makes a save a dry run: a save sent with `mode: "tm"` or `"search"` is written. The client sends none from a search or Time Machine view. `component_input_text` stores plain strings and is not rendered as HTML, which limits stored-XSS exposure.
- **Permissions.** Resolved via `getPermissions()` (`src/core/security/permissions.ts`; same 0 none / 1 read / 2 read+write / 3 admin scale). Read users (level 1) get the read-only `content_value`; defaults and saves require level >= 2.
- **Related components:** [component_text_area](component_text_area.md), [component_email](component_email.md), [component_number](component_number.md), [component_date](component_date.md), [component_iri](component_iri.md), [component_dataframe](component_dataframe.md), [component_select](component_select.md), [component_portal](component_portal.md).

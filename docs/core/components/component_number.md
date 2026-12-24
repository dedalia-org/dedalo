# component_number

## Overview

```json
{
    "could_be_translatable" : false,
    "is_literal": true,
    "is_related": false,
    "is_media": false,
    "modes": ["edit","list","tm","search"],
    "default_tools" : [
        "tool_propagate_component_data",
        "tool_time_machine"
    ],
    "render_views" :[
        {
            "view"    : "default | mini",
            "mode"    : "edit | list"
        },
        {
            "view"    : "line | print",
            "mode"    : "edit"
        },
        {
            "view"    : "text",
            "mode"    : "list"
        }
    ],
    "data": "array of items",
    "sample_data": [{"id": 1, "value": 5.27}],
    "value": "array of numbers",
    "sample_value": [4,-25,7.89]
}
```

!!! note "About the flags"
    `could_be_translatable`, `is_literal`, `is_related` and `is_media` are client-model classifiers consumed by the render layer (literal value vs relation locator vs media). For `component_number` they are fixed: it is a **literal-direct** component, it stores its own numeric value, and it is **never** translatable — its descriptor declares no `classSupportsTranslation`, so it is always instantiated with `lang = lg-nolan`.

## Definition

`component_number` manages numeric data (integers and floating-point numbers) with controlled type and precision. It is a literal-direct component: it owns and formats its own value, independent of any other ontology node, and persists that value through its section.

**Why it exists.** Plenty of cultural-heritage data is genuinely numeric and must behave as a number, not as text: it has to round to a fixed precision, sort numerically (not lexicographically — `100` after `99`, not after `1`), and be filterable with comparison and range operators in search. `component_input_text` cannot do any of that, so numeric fields use `component_number`.

**When to use it.** Measurements and counts: an object's height/width/weight in cm or g, a coin's diameter or die-axis, the number of pages in a manuscript, a quantity of fragments, an inventory count, a monetary amount, a temperature, a stratigraphic depth.

**When not to use it.**

- Years / dates / time spans → use [component_date](component_date.md) (it understands calendars, BCE, periods and partial dates; a year is not just a number).
- Catalogue or inventory **codes** that happen to contain digits but are identifiers, not quantities (e.g. `INV-0042`, leading zeros, codes you never sum or compare numerically) → use [component_input_text](component_input_text.md).
- A choice among a fixed numeric set → use [component_select](component_select.md) or [component_radio_button](component_radio_button.md).

!!! note "Not translatable"
    A number is the same in every language, so the component is non-translatable. Its language is always `lg-nolan`. It does **not** expose `tool_lang`.

## Data model

**Data type:** `array` of data items (the values payload of the datum `data` layer).

**Value type:** `array` of `numbers` (`int` or `float`), or `null`.

**Types supported:** `int` | `float`
**Default type:** none — a node without `type` stores the value as given (the client edit view still rounds it to 2 decimals)
**Default precision:** `2` (when `type` is `float`)
**Decimal separator (storage):** always `.` (a different *input* separator is an import-time concern only; see below)

### Storage shape inside the matrix `number` column

`component_number` writes to the matrix column **`number`** (its descriptor at `src/core/components/component_number/descriptor.ts` declares `column: 'number'`; no `classSupportsTranslation` flag, matching the non-translatable behaviour). Inside that column the value is keyed by the component `tipo`, and each item is a v7 value object `{id, value}` (no `lang` key is added because the component is non-translatable). It resolves through the same generic `src/core/resolve/component_data.ts` every literal component uses; see `src/core/components/component_number/samples/` for the verified wire shapes:

```json
{
    "number": {
        "test211": [
            { "id": 5, "value": 31416.2 },
            { "id": 2, "value": 55 }
        ]
    }
}
```

`value` always holds the unformatted numeric literal. The decimal point is `.` and there is **no** thousand separator in storage. Internationalized display (e.g. the Spanish/French `1.234,56` for the stored `1234.56`) is applied only in the render/view layer, never persisted.

When the component is instantiated it reads its data through its section. The items carry no language.

!!! info "Legacy lang-keyed export shape"
    Raw exports and ontology prior to the v7 dataframe normalization may present the value as a flat lang-keyed object:

    ```json
    { "lg-nolan": [104, -75.35] }
    ```

    Import still accepts this form: for the non-translatable number it extracts the first `lg-*` partition and normalizes each entry into v7 `{value}` items.

### Client data payload

On the wire the datum `data` carries the values as `entries` (the array the JS views iterate), e.g.:

```json
{
    "tipo": "test211",
    "section_tipo": "test3",
    "section_id": 1,
    "lang": "lg-nolan",
    "entries": [
        { "id": 5, "value": 31416.2 },
        { "id": 2, "value": 55 }
    ]
}
```

### Type / precision formatting

The server applies the node's `type` / `precision` to every value it stores — whichever door the value comes through (the edit view, an import, the API, an AI tool):

- `type: "int"` → truncated toward zero (`85.35` → `85`, `-3.7` → `-3`).
- `type: "float"` (or any other non-empty `type`) → rounded half away from zero to `precision` decimals (default `2`; `85.3568` → `85.36`, `1.005` → `1.01`).
- no `type` → stored as given, no rounding.
- `0` is a number and is stored as `0`.

A `precision` that is not an integer (for example the string `"2"`) is an ontology error, raised when a number has to be formatted with it: a save of a number to that field is refused with `ontology.invalid_node`, an import reports the cell as failed, and a thesaurus whose `section_map` `thesaurus.order` names that field fails to load a tree level where a term carries an order value. Clearing the field (an empty value) still saves, and a tree level with no order values still loads. The save answer carries the value as stored, so the edit view shows the rounded value.

Values already stored are not re-read through the format: after changing a node's `precision`, run **Update cache → regenerate** on the section to re-store its values with the new format.

The client JS model also applies the type on input, so the value the user sees while typing is already formatted.

Unexpected/non-numeric values are rejected client-side: the edit view flags the input and refuses to silently overwrite the entry with `null`.

## Ontology instantiation

A `component_number` is defined as an ontology node (a `ddo`) whose `model` is `component_number` and whose `parent` is the section (or a parent grouper) it belongs to. As a non-translatable component its `lang` is fixed to `lg-nolan`.

Node definition (illustrative):

```json
{
    "tipo"          : "numisdata133",
    "model"         : "component_number",
    "parent"        : "numisdata132",
    "section_tipo"  : "numisdata4",
    "translatable"  : false,
    "lg-eng"        : "Weight",
    "lg-spa"        : "Peso"
}
```

Realistic `properties` block for this component:

```json
{
    "type"      : "float",
    "precision" : 1,
    "css": {
        ".wrapper_component": { "grid-column": "span 3" }
    }
}
```

The `section_tipo` / `parent` wiring places the component as a column inside its section: on save, the generic engine (`src/core/section/record/save_component.ts`) writes the full updated item array back into the section's matrix row and appends the Time Machine audit row — the component never touches the database directly.

## Properties & options

| Property | Accepted values | Default | Effect |
| --- | --- | --- | --- |
| `type` | `"int"` \| `"float"` | (none: stored as given) | Numeric type. `int` truncates to an integer; `float` rounds to `precision`. |
| `precision` | integer (number of decimals) | `2` | Decimals kept when `type` is `float`. Applied on save (every door) and to the input `step`. Ignored for `int`. Negative values round the integer part. |
| `has_dataframe` | `true` \| `false` | `false` | Pairs each value item with a dataframe (uncertainty / qualifier / context) record. Required for literal mains (relation mains activate from the slot ddo alone); the control also renders read-only (Time Machine previews). Full ontology setup incl. a coloured rating: [component_dataframe](component_dataframe.md) → "Worked example — uncertainty rating on a literal". |
| `dato_default` | array of value items | (none) | Default value written when a record is created — never when an existing record is opened (see [Ontology authoring](../ontology/authoring.md#dato_default-a-default-is-written-when-the-record-is-created)). |
| `css` | object | (none) | Per-instance CSS injected into the datum `context`. Generic, shared by every component. |

!!! warning "Legacy `type` object form — deprecated"
    Ontology created **before 04/07/2024** used an object form like `"type": {"float": 2}`. This is incorrect/deprecated. Use the flat form `"type": "float"` + `"precision": 2`. The server reads an object `type` as `float` with the node's `precision` (default `2`) — the number inside the object is ignored.

!!! note "Verify in ontology"
    `type` and `precision` are the only numeric-specific properties this model reads. Any other property on a real node is a shared/`request_config` property, not a `component_number` feature — verify it in the ontology before relying on it.

## Render views & modes

Views are selected from `context.view`; the render dispatcher per mode lives in `js/render_<mode>_component_number.js`.

| View | edit | list | tm | search | Source |
| --- | :---: | :---: | :---: | :---: | --- |
| `default` | yes | yes | yes (via list) | yes | `view_default_edit_number.js` / `view_default_list_number.js` |
| `mini` | yes | yes | yes (via list) | — | `view_mini_number.js` |
| `line` | yes | — | — | — | `view_line_edit_number.js` |
| `print` | yes | — | — | — | rendered as `default` forced read-only (`permissions = 1`) |
| `text` | — | yes | yes (via list) | — | `view_text_list_number.js` |

Notes from the source:

- `tm` (Time Machine) is rendered with the **same** renderer as `list` (`render_list`), read-only.
- The CSS (`css/component_number.less`) only defines styling for `view_default` and `view_line`; `mini`/`text`/`print` reuse shared/default rules.
- Edit views render one `<input type="text">` per value inside `content_value`; input is sanitized live by `clean_value()` (commas → dots, strips non-numeric chars) and finalized by `fix_number_format()` on `change`. The `+` button adds a value; the per-row remove button deletes one.
- **Search** allows a single input (only one value). It turns commas into dots and drops only the characters that no search operator uses (see below), so ranges with negative sides (`-10...-5`) and comparison signs stay as typed.

### Search operators

Server-side the filter is turned into SQL by `src/core/search/builders/builder_number.ts` (dispatched from `src/core/search/conform.ts`); it builds JSONB existence/comparison predicates over `<column>->'<tipo>'`. Supported operators:

| Operator | Meaning |
| --- | --- |
| `*` | not empty |
| `!*` | is empty |
| `value1...value2` | between (inclusive range), e.g. `10...20`: one single value of the record must lie in the range |
| `value1...` | open range: the record has a value greater than or equal to `value1`, e.g. `5...` |
| `...value2` | open range: the record has a value less than or equal to `value2` (negative values included), e.g. `...5` |
| `...` | with nothing on either side: an empty input, no filter is applied |
| `>=` / `<=` / `>` / `<` | comparison |
| `!=42` | different: the record has a value and none of its values is `42` (the rest after `!=` reads with the same grammar, so `!=1...5` is "not between"). A record without a value does not match. Before 2026-09-29 this searched `= 0`. |
| `42`, `=42`, `==42` | equality |

Text that is no number (`roma`, `>=x`, `1.000,5`, a side of a range) is refused with a message that quotes it; it is
never searched as `0`. The exception is the quick search of a relation field, which sends one text to every field of
the target: there a number field simply matches nothing and the other fields answer.

## Import / export model

By default the import model uses the canonical **v7 array of value objects** (numbers carry no language):

```json
[{"value":104},{"value":-75.35}]
```

In a CSV cell (escaped):

```text
section_id;numisdata133
1;"[{""value"":104},{""value"":-75.35}]"
```

Alternative accepted formats:

1. **Plain number** (simplest) — the whole cell is one number, e.g. `33.85`. The plain value is meant to **replace** any previous data, parsed to a real `int`/`float` with a configurable decimal separator.
2. **Array of bare numbers** (v6 form) — `[104,-75.35]`.
3. **Lang-keyed object** (legacy raw export) — `{"lg-nolan":[104]}`; the first `lg-*` partition is extracted and normalized.

The import engine (`conformImportData()`, `src/core/tools/import_data.ts`) parses all three: a plain cell with the column's decimal separator (currency symbols and units stripped), a JSON cell's numeric strings cast to numbers. The result is formatted with the node's `type` / `precision` (see above), so the import preview shows the value that will be stored.

See the full import definition in [importing_data.md → Numbers](../../using/importing_data.md#numbers) and the export model in [exporting_data.md](../../using/exporting_data.md).

## Notes

- **Persistence path.** The generic TS save engine (`src/core/section/record/save_component.ts`) writes the component's item array to the section's matrix row. The client sends no save from a search or Time Machine view; the server does not look at the request's `mode`, so a save that reaches it for a real record is written. Time Machine rows are written after a successful save.
- **Sortable.** Lists can be ordered by a `component_number` column. `resolveSortable()` (`src/core/resolve/structure_context.ts`) defaults every model to sortable and only a specific set of descriptors opt out (`component_number`'s descriptor is not one of them), so a list can order by the numeric value in the matrix `number` column.
- **Default tools.** Toolbar tools are supplied as read-only `context` entries. Real instances commonly carry `tool_propagate_component_data` and `tool_time_machine` (see `samples/context.json`); no `tool_lang` (non-translatable).
- **Observers / observables.** No number-specific observer logic; configured in ontology `properties` like any other component. An observer whose `observe` entry has a `server` block is recomputed by the engine after every write of the number (a save, an import, a tool, a Time Machine restore); one with only a `client` block reacts in the browser. See [Observers](../system/observers.md).
- **Related components:** [component_input_text](component_input_text.md) (numeric-looking codes/identifiers), [component_date](component_date.md) (years and time), [component_select](component_select.md) / [component_radio_button](component_radio_button.md) (fixed numeric choices), [component_dataframe](component_dataframe.md) (uncertainty/qualifier framing of each value).
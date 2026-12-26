# sections

The plural **collection concept**: given a search query (an SQO) or a set of
locators, resolve the matching records of a `section_tipo`, enumerate their
`section_id`s, and perform bulk deletes. It answers *"which records of this
section exist?"* — not the one that reads or writes a single record.

> See also: [Sections concept](index.md) · [section](section.md) · [section_record](section_record.md) · [Components](../components/index.md)

There is **no `sections` object to instance**. The envelope shape, the
SQO-normalization rules and the search → rows → per-record fan-out are a set of
plain async functions in `src/core/section/read.ts` (`readSection`,
`readSectionRows`, `deriveSectionDdoMap`). A caller just calls the function with
an `Rqo`.

## Role

Where the [section concept doc](index.md) explains the matrix-table model — a
logical record is the pair `(section_tipo, section_id)`, and all records of
every section live in one `matrix` table — the `sections` concept operates over
the **collection** of records that share a `section_tipo`. It does not own a
record's data or its database I/O; it runs a search and hands back the result.

Three sibling concepts share the "section" name and are easy to confuse. Keep
the distinction crisp:

| concept | scope | owns | typical job | module home |
| --- | --- | --- | --- | --- |
| **`section`** (singular) | one section *type* (one `section_tipo`) | the table abstraction: components, permissions, the shared `relations` array | build a section's context, resolve its children | `src/core/concepts/section.ts`, `src/core/section/context.ts` |
| **`section_record`** | one record *row* `(section_tipo, section_id)` | the physical per-record I/O (read / save / delete / duplicate) | load, persist or delete a single row in `matrix` | `src/core/section_record/`, `src/core/section/record/` |
| **`sections`** (plural — *this concept*) | the *collection* of records of a `section_tipo` | nothing persistent; it runs a search over the matrix | list the `section_id`s, fetch list data, bulk-delete records matching a query | `src/core/section/read.ts` |

In short: `section` is the type, `section_record` is one row, and `sections` is
"the set of rows". `sections` never touches a column directly — it delegates
reads to the [search / SQO](../../api/sqo.md) machinery and per-record deletes to the
`section_record` write path.

## The SQO-normalization contract

`readSectionRows()` (`src/core/section/read.ts`) applies two rules:

- **SQO cloning + limit defaulting.** The caller's SQO is never mutated in
  place: it is cloned and sanitized first. When the client sends no `limit`,
  edit mode reads exactly one record; any other mode takes the section's own
  `request_config` page size, else the global `DEDALO_MAX_ROWS_PER_PAGE`
  default (`10`). Every value resolves later, per record, through the
  structure-context/subdatum machinery. See the `clientLimitMissing` handling
  there.
- **Envelope shape.** The `data[]` array leads with one envelope item
  `{typo:'sections', tipo, section_tipo:[], entries:[...]}`. Each entry is a
  locator carrying `paginated_key = row_index + sqo.offset`. An empty result
  still emits this envelope (context only, no crash).

## The engine — `src/core/section/read.ts`

| function | purpose / returns |
| --- | --- |
| `readSection(rqo, principal?)` | The full read: `context[]` (deduplicated by `contextKey`, first occurrence wins) plus `data[]` (the `sections` envelope followed by one item per resolved component ddo, record-major/ddo-minor). The single entry point for both `list` and `edit` reads. |
| `readSectionRows(rqo, principal?)` | Runs the SQO through the search engine (`pickReadSource` → the matrix source or the Time Machine `tm` source), builds the envelope, and drives the per-row/per-ddo emission (`emitDdoData`). |
| `deriveSectionDdoMap(sectionTipo, ownerSectionTipo, mode)` | When the client sends no `show.ddo_map`, derive the section's default columns from its ontology `request_config` (the v5/v6 builders). |

There is no shared "enumerate every matching `section_id`, ignoring pagination"
helper. A caller that needs one (limit `0`, offset `0`, `full_count = false`,
`select = []`) builds its own no-limit search over `buildSearchSql`
(`src/core/search/sql_assembler.ts`) — `tools/tool_update_cache` is the worked
example.

## Bulk delete — the `delete` API action

The `delete` action handler (`src/core/api/handlers/dd_core_api/delete.ts`) is the
API's single delete entry point, for both one record and an SQO-matched set:

```ts
// the 'delete' action (essence)
const sectionTipo = source.section_tipo ?? source.tipo;
const deleteMode = requestedDeleteMode(source.delete_mode, rqo.options); // 'delete_data' when unsaid; refused in options
// ... permission gate, area-write refusal ...
const targets = recordId !== null // source.section_id, or the SQO's single pin
  ? [await authorizedRecord(principal, sectionTipo, recordId, deleteMode)]
  : /* SQO-matched ids, global-admin only */ await authorizedSelection(principal, sectionTipo, rqo.sqo);
for (const targetId of targets) {
  const outcome = deleteMode === 'delete_record'
    ? await deleteSectionRecord(sectionTipo, targetId, principal.userId)
    : await deleteSectionData(sectionTipo, targetId, principal.userId);
}
```

Its guarantees, in the order they are enforced:

- **Permissions.** Requires `getSectionPermissions(principal, sectionTipo) >= 2`
  (`src/core/api/handlers/dd_core_api/delete.ts`); refused otherwise.
- **Per-record scope gate.** A non-global-admin deleting one record — an explicit
  `section_id`, or an SQO that says nothing but one `filter_by_locators` pin of the
  section, as the list row and the preset panels send it — must have that record inside their projects filter
  (`isRecordInScope()`, `src/core/security/record_scope.ts`). Without this, a
  level-2 user could delete a record they can never see — a cross-project IDOR.
  Global admins are unscoped.
- **Multiple-delete guard.** Any other SQO-based delete (a filter, several pins,
  all records found) requires `principal.isGlobalAdmin`, and fails closed.
- **Cross-section leak guard.** When deleting from an SQO, matched rows are
  filtered back down to the gated `sectionTipo` before any delete runs.
- **Ontology cascade.** Deleting a `hierarchy1`/`ontology35` registry record
  (`ONTOLOGY_MAIN_SECTIONS`, `src/core/ontology/ontology_delete.ts`) in
  `delete_record` mode **uninstalls its whole TLD** — every `dd_ontology` node,
  the main record, and every node record. Global-admin only, matching the blast
  radius. The uninstall is one transaction: an error part-way undoes all of it,
  and the registry record stays locked until it ends.
- **`delete_mode`** chooses the per-record operation: `delete_record` calls
  `deleteSectionRecord()` (full removal, Time-Machine-backed — see
  [`section_record`](section_record.md)); `delete_data` (the default) calls
  `deleteSectionData()` (clears the data, keeps the row). A
  `hierarchy1`/`ontology35` registry record refuses `delete_data`: emptying it
  would leave a TLD installed with no record of it
  (`request.invalid_options`; `perm.denied` for a non-administrator).

!!! warning "A parent with children is skipped, not orphaned"
    A `delete_record` on a tree/thesaurus record that still has
    `component_relation_children` is **refused for that record**: it is skipped
    and its child ids are enumerated back in the response errors, so the subtree
    is never orphaned. The check uses the *computed* inverse children lookup, not
    a stored value.

    Pass `options.delete_with_children` to bypass it deliberately. It never
    applies in `delete_data` mode (which empties the row but keeps it, so nothing
    can be orphaned), and it does not block the ontology cascade above — that
    path legitimately tears down whole trees.

## When it is used

Reach for the `sections` concept (`readSection`/`readSectionRows`, or the
`delete` action) when you are working with **the set of records of a
section_tipo**, not a single one:

- **List mode / search results.** The `dd_core_api.read` action, for a `list`
  or `tm` mode read, calls `readSection()` with the client's navigation SQO;
  the returned `{context, data}` envelope is what the client list view
  ([`section_list`](section_list.md)) renders.
- **Enumerating / iterating every record.** When a tool needs every matching
  `section_id` (e.g. to loop and re-save each), build a no-limit search over
  `buildSearchSql` directly (see `tool_update_cache`) rather than paginating.
- **Bulk delete.** The `delete` API action is the single chokepoint for
  permission checks, the scope and multiple-delete guards, the children
  refusal, and ontology coherence — whether the caller passes one `section_id`
  or an SQO matching many.

Use the singular **[`section`](section.md)** instead when you need one section
*type*'s context, permissions, or buttons, and
**[`section_record`](section_record.md)** when you need to read, save or delete
one specific row. The `sections` collection concept is the wrong tool for
editing a single record: it only locates and bulk-removes.

## Examples

### Read a list page

```ts
import { readSection } from '../section/read.ts';

const result = await readSection(
  {
    action: 'search',
    source: { tipo: 'oh1', section_tipo: 'oh1', mode: 'list', lang: 'lg-spa' },
    sqo: { section_tipo: ['oh1'], limit: 10, offset: 0 },
  },
  principal,
);

// result.data[0] → { typo: 'sections', tipo: 'oh1', section_tipo: [], entries: [...] }
// result.data[1…] → one item per resolved component ddo, per record
```

### Bulk delete a set of records

```ts
// via the API 'delete' action — an sqo that selects records requires a global-admin
// principal; one record (an explicit section_id, or a single pin like this) does not.
const rqo = {
  action: 'delete',
  source: { section_tipo: 'oh1', delete_mode: 'delete_record' },
  // the limit is mandatory on a selection: a number, or null for every record found
  sqo: { section_tipo: ['oh1'], filter_by_locators: [{ section_tipo: 'oh1', section_id: 127 }], limit: 1 },
};
// → { ok: true, request_id: '…', data: [127] } (parents refused for their children ride in notices: record.delete_children_refused)
```

## Related

- [Sections concept](index.md) — the matrix-table model and the section module family.
- [section](section.md) — the singular section type (table abstraction & orchestrator).
- [section_record](section_record.md) — physical per-record database I/O.
- [Components](../components/index.md) — the fields that live inside a section.
- [SQO](../../api/sqo.md) — the Search Query Object machinery `sections` delegates every query to.
- [Locator](../locator.md) — the pointer type accepted in filters and returned in `entries`.

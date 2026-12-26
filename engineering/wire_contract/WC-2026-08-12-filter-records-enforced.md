# WC-2026-08-12-filter-records-enforced — component_filter_records is a LIVE row-level ACL, not a stored decoration

- **Date:** 2026-08-12 (engineering/TODO.md "component_filter_records (dd128 →
  dd478) does not work correctly").
- **Decision:** DEC-15 (deliberate divergence), DEC-12 (tripwire in the same
  change).

## What the component is

`component_filter_records` (`dd478`, on the USER record, `misc` column) is the
row-level access control that names INDIVIDUAL records a user may see, per
section — the finer-grained companion of the project-based `component_filter`:

```json
[ {"id":1,"tipo":"rsc170","value":[1,8,9]},
  {"id":2,"tipo":"numisdata3","value":[3]} ]
```

reading as *"in `rsc170` this user sees only records 1, 8 and 9"*.

Three separate things were wrong, all of them the same shape: the component
existed and the datum was stored, but NOTHING downstream consumed it.

## 1. The editor rendered ZERO rows (a bug, not a divergence)

PHP builds the item in one place for every door
(`core/component_filter_records/component_filter_records_json.php:117-152`):
`list`/`tm` emit `get_list_value()` and NO `datalist` key; every other mode emits
the stored entries **plus** `datalist` = `get_datalist()` — the sections the
LOGGED user administers (level ≥ 2), `{tipo, permissions, label}`, label-sorted.

TS emitted a hardcoded `datalist: []` in `section/read.ts` for every mode, and
computed the real list in ONE door only (`section/read_facade.ts`, the direct
component `get_data`). The section read — the door the edit form actually uses —
therefore always served the empty array, and both client renders that consume
the key are unguarded (`view_default_edit_filter_records.js:142` and
`render_search_component_filter_records.js:165` both do `datalist.length`), so
the component rendered its header row and nothing else.

**Shape after:** the datalist rides the model's emit hook
(`components/component_filter_records/emit.ts`), so the section read and
`get_data` serve the same key, and `list`/`tm` omit it exactly like PHP. The
hardcoded stub and the read_facade special case are both deleted — one writer.

## 2. A SEARCH-mode filter row emitted no item at all (a bug, not a divergence)

The search panel builds each filter component with a client-minted
`section_id` (`'search_<n>'`, `search.js get_section_id`) that addresses no
record. `readComponentData`'s LITERAL branch answered `[]` for a null record, so
`self.data` stayed `{}` and the unguarded `data.datalist.length` threw: the
`dd478` filter row never reached `rendered`. The relation branch and the
select/filter family already had the carve-out; the literal branch now shares
it — a search-mode no-record read serves the component's own item (`entries: []`
plus the model's decorations), which is what PHP's `get_json` does for any
component with permissions > 0, record or not. The synthetic id is echoed
VERBATIM (the client matches `String(el.section_id)===String(self.section_id)`)
and `row_section_id` is absent, there being no record row.

## 3. THE DIVERGENCE — the allow-list is now ENFORCED

**Shape before (PHP).** Two conditions, and BOTH refuse:

- `build_filter_by_user_records` (`core/search/trait.where.php:133-180`) returns
  immediately unless `DEDALO_FILTER_USER_RECORDS_BY_ID === true`. The constant
  defaults to false in `stub.php` and `sample.config.php`, and v7 classifies it
  `DROPPED` / `NO_CONSUMER` (`src/config/migration_map.ts`).
- Even with the constant ON the clause is DEAD. It tests
  `isset($filter_user_records_by_id[$section_tipo])` against
  `component_filter_records::get_user_filter_records()`, which returns
  `component_common::get_data()` — the raw, INTEGER-KEYED entries array, never
  the `section_tipo → ids` map its own docblock
  (`class.component_filter_records.php:73-79`) describes. The `isset` never
  matches, so the `IN` clause is never appended in any install.

**Shape after (TS).** `security/filter_records.ts` reads the datum as the
DOCUMENTED map, and `search/sql_assembler.ts buildUserRecordsFilter` ANDs one
predicate into the same `whereParts` the projects filter uses:

```sql
AND (rs170.section_id IN (1,8,9))
```

Because `record_scope.ts isRecordInScope` runs the real assembler, the list, the
count, every UNION branch, `get_data` and the per-record probe inherit it — the
"one rule, both doors" posture of WC-2026-08-09-users-section-record-scope.

**Why diverge.** An allow-list an administrator saves and the engine then ignores
is a security ILLUSION: the admin sees a configured restriction and the user sees
every record. Either the component enforces or it should not exist; a heritage
install must not carry a third option. There is no v7 constant to gate it on by
design (v7 has no dead config keys), and presence of the datum IS the intent —
the empty case is the overwhelming default and produces a byte-identical query.

**Precise semantics, and why each choice:**

- **Applies to global admins too.** PHP's clause has no admin arm, and an admin
  with no allow-list (the normal case) is unaffected either way. A restriction
  someone deliberately wrote onto an account is not silently voided by a flag on
  the same account.
- **Skipped for internal searches** (no principal) — the projects-filter posture.
- **An empty `value: []` is NOT a lockout**: the entry is skipped. The editor
  never writes it (emptying the input sends `action:'remove'`; since 2026-12-24 a
  text that is not a list of ids is not sent at all — it used to be saved as
  `value: []`, which lifted the restriction, RDA-1379 —
  `component_filter_records.js change_handler`), so it can only come from
  hand-edited data or from a save before that date, and reading it as "sees nothing" would blank a
  section for that user with no UI affordance showing why. PHP would emit
  `IN ( )` there — a SQL syntax error.
- **Ids are int-validated at the reader and interpolated as literals**, not
  bound: PHP does the same (SEARCH-04) to avoid an N-placeholder explosion on a
  large list, and a validated integer has no injection surface. The
  `section_tipo` guards ARE bound, like every other tipo in the assembler.
- **Multi-section gates only the named branch.** PHP builds one clause from the
  FIRST section and copies it into every UNION branch; here each section
  self-selects behind its own `section_tipo` guard, so an allow-list on one
  branch cannot silently drop the siblings (the WC-011 posture).
- **Duplicate entries for one section UNION** rather than last-one-wins: the
  editor keys its rows by tipo, so duplicates are legacy/hand-edited data and
  both id sets were authored as allowed.
- Cached per user (`createDataCache`, evicted on any `dd128` write) — the
  `getUserProjects` posture, so an edited allow-list takes effect on the next
  search.

## Gate reconciliation

`test/unit/filter_records_native.test.ts` — the reader's parse rules (dedup,
int validation, empty-entry skip), the predicate (named section restricted,
unnamed section untouched, no-datum user unfiltered, internal search never
gated, multi-section per-branch), and the datalist mode rule (`list`/`tm` omit
the key, `edit`/`search` always carry it, fail-closed empty without a
principal).

**No re-harvest.** The frozen oracle store holds no `dd478` data item at all
(no harvested interaction carries one) and no harvested search ran as a user
with an allow-list, so no fixture response changes. The PHP shapes above are
recorded from the frozen source as fossils.

## Addendum 2026-12-13 — the global-admin arm at every per-record door (RCY-163)

"Applies to global admins too" held for the LIST only. The assembler's clause has
no admin arm, but every per-record scope door answered `true` for a global admin
before any leg: `principalCanAccessRecord` (get_data, resolve_data targets, tool
record doors), `scopeRecords` in all three shapes (inverse/related panels,
indexation grid, the related row set), `filterLocatorsInScope`, the related-host
gates, `frontierRecordAllowed`, the inverse withholding
(`relation_core currentRecordWithholding`), the dataframe `delete_target` door and
the diffusion frontier (`frontierTargetAllowed`). A global admin whose own list
showed record 1 was served record 2 by any of them.

**Now.** Each admin arm asks ONE predicate, `security/filter_records.ts
globalAdminAllowList`: the same allow-list, the same `section_id IN (…)`
membership. An admin with no datum (the normal case) is unaffected, byte for byte;
an admin with one is refused at those doors exactly where the list hides the
record (`perm.denied` / withheld / dropped, as each door answers a non-admin).
Grants, projects and the record ACL still do not apply to an admin. The dispatch
door's emission check (`scope_ledger`) still judges non-admin answers only.

Gates: `test/unit/admin_allow_list_doors_native.test.ts` (every door above
against the list answer, control admin unrestricted; one mutant per door);
`diffusion_frontier_scope_native` LAW 7 (frontier + hop target).


## Addendum 2026-12-13 (review fold of RCY-163) — four doors still dropped the admin's list

The class (an `isGlobalAdmin` shortcut ahead of a record-scope decision) had four
more sites, each serving an admin a record their own list hides:

- **Export selection** (`diffusion/export/grid.ts`): the selection ran with NO
  principal for an admin, so the assembler applied no dd478 clause. It now passes
  the caller's principal for every caller: for an admin, the assembler applies
  only their list (no projects, no record ACL) — the rows their list shows.
- **Export frontier** (same file): an admin's walk carried no frontier, so a stored
  locator led out of the list. An admin whose OWN list restricts them now carries
  the frontier (`frontierRecordAllowed` has the admin arm): a crossing to a record
  outside the list is refused loudly, as for a reader. An unrestricted admin's walk
  is unchanged, byte for byte. That frontier is RECORD-ONLY (grid.ts
  `adminExportComponentLevel`, the scope's injected component level): Gate B admits
  every component to an admin, so the walk's component key answers the same (a first
  cut of this fold armed the component key too and failed a restricted admin's export
  on component grants that have nothing to do with dd478 — caught in review).
- **Export download re-check** (`tools/tool_export/server/access.ts
  exportRecordScope`): an admin's fingerprint was the flag alone, so a list change
  after the build never closed the export. It now includes the admin's list when
  they have one; an admin with none keeps the flag-only fingerprint, byte for
  byte (finished exports stay open).
- **AI retrieval** (`ai/rag/retrieval.ts` record check) and the numisdata
  acquisition's company pick (`tools/tool_numisdata_acquisition`): the principal
  was dropped for an admin before the assembler / `isRecordInScope`.

Gates: `admin_allow_list_doors_native` — export (selection = 1; the crossing to
the record outside the list refused; control = the same admin with the list
removed: both records, the crossed value present), RAG (listed record only;
control both), download fingerprint (list ≠ no list = flag-only hash), and a census
over `src/` + `tools/` of the two shortcut spellings. `tool_export_job_native` H2:
the admin leg now asserts the ruled contract (a narrowed list closes the finished
export; a new walk reaches the listed record only). Mutants red: selection
principal dropped (1), frontier off for admins (1), RAG principal dropped (1),
numisdata shortcut (census, 1), flag-only fingerprint (2), component key armed
for the admin (`admin_allow_list_doors_native` "crossing INSIDE their list is not
refused on component grants" — neither the hop nor its value granted to the admin's
profile; 2 red).

## Addendum 2026-12-17 (RC Phase C2, Z2 — RCZ-065 / RCZ-115 / RCZ-296) — three more client-visible edges

- **Multi-delete selection (RCZ-065)** (`dd_core_api.ts selectMultiDeleteTargets`): an
  sqo-driven multi-delete built its target search without the caller's principal, so a
  restricted admin's selection ignored their list. It now runs with the principal: an admin
  whose list shows record 1 of S (2 hidden), sending a multi-delete matching both, gets
  `data: [1]` and record 2 is left alone (was `[1, 2]`, both deleted). An admin with no list:
  unchanged, byte for byte.
- **Frontier carve-outs (RCZ-115)** (`security/frontier_scope.ts frontierRecordAllowed`):
  only an UNRESTRICTED admin short-circuits; a restricted one meets the same carve-outs as a
  reader, in the same order, BEFORE their list — the root user label (dd128/-1) and an
  external non-address id are not records. Their export walk across root's author locator,
  or across an external id, used to be refused loudly at the frontier; it now passes, as a
  reader's does. A crossing to a real record outside the list is still refused.
- **The dispatch door's emission check (RCZ-296)** — supersedes "still judges non-admin
  answers only" above: a global admin bound by their own list is a JUDGED principal
  (`scope_ledger.ts isJudgedPrincipal`, the ledger's `restrictedAdmin` set by dispatch). On
  an ARMED server only (test process, `DEDALO_DEV_MODE`; inert in production) a `scoped`
  door that answers such an admin without consulting the record-scope predicate answers
  `internal.invariant` (500) instead of `ok`; an `admin_only` door still admits them.

Gates: `admin_allow_list_doors_native` — the multi-delete selection (list ∩ match), the
carve-out leg, "a restricted admin is a JUDGED principal", and "dispatch judges a restricted
admin — the wiring" (through `dispatchRqo`; mutants red: flag line dropped, admin_only arg
dropped, old shortcut). No fixture changes (no harvested interaction ran as an admin with a
list); no re-harvest.

## Addendum 2026-12-23 — a restricted admin's publication (RDA-376)

The diffusion walk's target door (`src/diffusion/resolve/resolver.ts frontierTargetAllowed`)
passes a target unasked only for an UNRESTRICTED principal. A global admin bound by their own
record list is judged on the record key like everyone; the section key stays open to an admin.
Before, every global admin passed, list or not. Gate: `admin_allow_list_doors_native`
(`textLinkVerdictOf`).

## Addendum 2026-12-24 — root's datalist does not depend on a profile

PHP read `get_datalist()` from the grant table for every user, root included. Root is
governed by no profile, and since its hierarchy set-ups no longer grant one
(WC-2026-11-10-hierarchy-rebuild-ownership) its table is empty on a new installation:
the field came with `datalist: []` and no row. **Shape after:** for root, the sections of
the area walk without the denied areas (`src/core/ontology/area_walk.ts`), at the level the
permission rule gives root; a consultation-only section stays out. Every other user:
unchanged. Gate: `test/unit/filter_records_native.test.ts`.

**Addendum 2026-12-24 (RDA-901).** One stored entry per section: an `update` whose `tipo`
already has an entry REPLACES that entry and keeps its id (sent with no item id, with `''` or
with an id no longer stored, and within one save too), instead of adding a second one the reader
unions with the first. Duplicates already stored collapse on the next edit of that section: the
`update` drops the other entries of its `tipo`, a `remove` takes them all. An explicit `insert`
and a `set_data` still store what they are sent. Gate:
`test/unit/filter_records_native.test.ts`.

## Addendum 2026-12-24 — a save never stores an entry that restricts nothing (RDA-1379)

- **Before:** the save door stored any object as a `component_filter_records` item. An entry with no
  usable id (`{tipo, value: []}`, `['oh12']`), or with no section `tipo`, is read as *no restriction*,
  so storing one opened the section whole and answered ok.
- **After:** an `insert`, `update` or `set_data` item must be `{tipo, value}` with a section tipo and a
  non-empty array of positive integers; anything else answers `request.invalid_data` and nothing is
  written. A restriction is lifted with `remove`, `clear`, or a `set_data` without the entry. The
  enforcement of what is already stored does not change. A stored list in another shape (an id
  written as text, an entry with an empty list) is refused too when a save re-sends it (an import of
  an exported cell, the propagate tool). A Time Machine restore is no save: it puts the old value
  back as it was, such an entry included.
- The log-only text of this refusal and of the no-field one is now `no usable value for <model>`
  (`WC-2026-11-21-empty-literal-stored-absent` quotes `no value field for`).
- **Gate:** `filter_records_native` (RDA-1379); the assistant's plan validation asks the same law
  (`agent_change_plan`).

## Addendum 2026-12-24 — the activity metric's user names (RDA-1782)

- **Before:** `get_activity_metric` and the area dashboard named every user with activity to a global
  administrator, their own `dd478` list on the users section notwithstanding.
- **After:** a user outside that list answers `User #<id>`, as for any reader who may not see the record.
- **Gate:** `admin_allow_list_doors_native` (RDA-1782, and the census over every written form of the shortcut).

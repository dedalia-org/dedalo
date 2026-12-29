# area_maintenance

> The system-administrator area (`dd88`, "Maintenance") — the back-office
> dashboard that hosts the operational widgets an administrator uses to back up,
> migrate, reconcile, rebuild and inspect a Dédalo installation.

> See also: [area](area.md) · [Areas](index.md) ·
> [dd_area_maintenance_api](../../api/classes/dd_area_maintenance_api.md) ·
> [Architecture overview](../architecture_overview.md)

This is the **subsystem reference** for the Maintenance area: how the widget
catalog is assembled, how a widget request is dispatched and gated, what each
widget does, and how to add one.

## Role

`area_maintenance` is the area model of the top-level "Maintenance" menu node,
ontology tipo **`dd88`**. Like every [area](area.md) it is an ontology node with
no matrix table and no records of its own. What makes it special is its payload:
instead of aggregating descendant sections into a statistics dashboard, its
`data` item carries a **`datalist` of widget descriptors**, and each widget is a
self-contained back-office operation.

In the area behavior taxonomy (`src/core/concepts/area.ts`) it carries the
`maintenance` behavior — its own branch, its own subsystem.

!!! warning "Who may use Maintenance"
    One rule opens the area, and every door asks it — the menu entry, the
    page, the area read and *every* widget dispatch
    (`canAccessMaintenanceArea` in `src/core/security/permissions.ts`):

    - the superuser (`root`), always;
    - a **global administrator** or a **developer** whose profile grants the
      Maintenance area (`dd88`) at level 2 (read and write).

    The role alone is not enough, and neither is the grant alone. Anyone else
    gets no menu entry, and the read and every dispatch answer `403`; the gate
    is not delegated to the menu having hidden the area. A user whose *Default
    section* is Maintenance but who fails the rule simply lands elsewhere after
    login. The superuser lands on Maintenance after every login that names no
    page.

## Where the engine lives

| module | role |
| --- | --- |
| `src/core/area/read.ts` | The `maintenance` behavior branch of `dispatchAreaRead`: the maintenance rule, structure context, and the widget catalog as `data[0].datalist`. |
| `src/core/area_maintenance/widgets/registry.ts` | The catalog assembly and the three dispatchers (`buildMaintenanceDataItem`, `dispatchWidgetRequest`, `dispatchGetWidgetValue`). |
| `src/core/area_maintenance/widgets/support.ts` | The shared contract: `WidgetModule`, `WidgetSpec`, `WidgetHandler`, `WidgetResponse`. |
| `src/core/area_maintenance/widgets/<widget_id>.ts` | One module per widget — the unit of work. |
| `src/core/api/handlers/dd_area_maintenance_api.ts` | The four API actions, registered under the `dd_area_maintenance_api` key. |
| `src/core/area_maintenance/backup.ts`, `user_stats.ts` | Heavier operations the widgets call into. |

## The widget model

A widget is **one module file** exporting one `WidgetModule`:

```ts
export const widget: WidgetModule = {
    spec: {
        id      : 'counters_status',     // the wire id the client sends
        category: 'integrity',           // the dashboard group
        label   : { kind: 'label', key: 'counters_status' },
    },
    apiActions: {                        // the EXPLICIT method registry
        modify_counter: countersModifyCounter,
    },
    getValue  : countersGetValue,        // the panel-open value load
    eagerValue: countersEagerValue,      // optional: a value pre-computed into the catalog
};
```

- **`spec`** is the catalog entry: id, category, label rule and optional CSS
  class. The `id` is what the client sends as `source.model`.
- **`apiActions`** is the widget's method registry. **A method exists on the API
  if and only if it is listed here** — there is no "any exported function is
  callable" fallback. This is the security boundary, not a convenience.
- **`getValue`** answers the panel-open value load. A widget without one returns
  an explicit "unavailable" error rather than silently nothing.
- **`eagerValue`** pre-computes a value into the catalog so the folded dashboard
  card and the opened panel paint from identical data. It is fail-soft: a widget
  whose value cannot be computed must never break the dashboard read.

> **`getValue` is a PAIR — the server field and the client's
> `<widget>.prototype.get_value` binding are one switch with two halves, and
> either half alone is a broken panel.** The value fetch is driven by
> `widget_common.prototype.load()`, which the dashboard fires when a panel
> opens (plus, at idle, for `background` widgets and for panels restored in the
> open state). That loader **no-ops when `typeof self.get_value !== 'function'`**,
> so:
>
> - client binding **without** a server `getValue` → the read is refused with
>   `maintenance.widget_unavailable`: the panel shows that error and a Reload
>   button, and none of its actions.
> - server `getValue` **without** the client binding → the loader never runs,
>   `self.value` stays whatever the catalog carried (`null` for a widget with no
>   `eagerValue`), and the panel paints EMPTY while a perfectly good value sits
>   unrequested on the server.
>
> `test/unit/maintenance_widget_get_value_tripwire.test.ts` gates the pairing in
> both directions, so a half-wired widget fails there rather than in an admin's
> browser. Deliberately having NEITHER half is agreement and passes.

> **A value that was not read is never drawn as a state.** Until `get_value`
> answers, `widget_common` draws an empty body with the loading mark; when the
> read fails it draws the error and a Reload button, and the next opening reads
> again. The widget's own content — its controls included — is drawn only from a
> value the server gave. A widget with something true to show in one of those two
> moments names it on its prototype: `own_read_states = ['pending']` (or
> `'failed'`), and its render then receives a `null` value.

> **Budget `getValue` as load-time cost (WC-071).** Whatever it does happens
> per panel open, per admin, in both Map and List views — and immediately at
> dashboard load for `background` and restored-open panels. `dataframe_control`
> is the worked example of getting this wrong: its `getValue` ran a
> whole-database integrity scan that could not finish inside the statement
> timeout. It now has NEITHER half of the pair and scans only on an operator's
> click. If the work is unbounded or scales with table size, it belongs in
> `apiActions` behind a button, not in `getValue`.

A widget handler returns a `WidgetResponse` `{ data, msg?, errors?, extend? }`
(`widgets/support.ts`); `dd_area_maintenance_api` turns it into envelope v2
`{ ok: true, request_id, data, … }`, with `msg`, a non-empty `errors` and the
`extend` keys as top-level extension keys. A widget fails by throwing a
`DedaloError`; there is no `result` key.

Adding a widget is **one new module file plus one import line** in
`registry.ts`. There is nothing else to register.

## Dispatch and its four gates

`dd_area_maintenance_api` exposes exactly four actions:

| action | what it does |
| --- | --- |
| `widget_request` | Dispatch `source.action` to a method in the named widget's `apiActions`. |
| `get_widget_value` | Call the named widget's `getValue`. The panel-load and dynamic-refresh path. |
| `lock_components_actions` | Area-level (non-widget) action: `get_active_users` / `force_unlock_all_components`. |
| `parse_simple_schema_changes_files` | Area-level (non-widget) read: one ontology schema-change file for the `component_security_access` **Latest changes** selector. |

`dispatchWidgetRequest` (`registry.ts`) applies four gates, in order:

1. **The maintenance rule** — a principal it refuses is refused outright.
2. **Options must be an object** when present.
3. **The widget id must be in the catalog** — checked against the static module
   list, so an action never pays for the catalog's eager values.
4. **The method must be registered** in that widget's `apiActions` — otherwise
   `tool.method_not_allowed`.

`dispatchGetWidgetValue` applies the maintenance rule, validates the widget id against
an identifier pattern, and calls the widget's `getValue`.

```mermaid
flowchart TB
    C["Client widget JS<br/>rqo { dd_api: dd_area_maintenance_api }"]
    C -->|"action: widget_request"| WR["dispatchWidgetRequest"]
    C -->|"action: get_widget_value"| GV["dispatchGetWidgetValue"]
    C -->|"action: lock_components_actions"| LC["dispatchLockComponentsActions"]
    WR -->|"rule → options → catalog id → apiActions"| WM["widgets/&lt;id&gt;.ts — the registered handler"]
    GV -->|"rule → id pattern → getValue"| WM
    LC -->|"rule"| LCW["widgets/lock_components.ts"]
```

!!! warning "Dispatchability is not authorization"
    `apiActions` answers *"is this method reachable at all?"*. It is orthogonal
    to what the operation itself checks. Several widgets add their own
    conditions on top — the data-version upgrade requires maintenance mode, for
    example. Who may call each operation is the door class the dispatcher
    enforces, listed in [Who may run each operation](#who-may-run-each-operation).

## Who may run each operation

Every operation declares a door class, and the dispatcher enforces it before the
operation runs. Two kinds of caller appear in the table:

- **the superuser** — the root account, and nobody else;
- **a maintenance admin** — the superuser, or a global administrator or developer
  granted the maintenance area (`dd88`) at level 2. Giving a colleague that grant
  lets them run every operation marked *a maintenance admin*, including those
  that write state: the area and menu lists, counters, caches, database assets,
  tools, diffusion jobs.

The table is generated from the engine's door table, so it is the rule the
server applies. `check_config.set_maintenance_mode` has one more condition: it does
not turn maintenance mode **off** while an update run is in flight, or while another
operation that rewrites the database is running.

The panels follow the same table. Each panel's value carries `capabilities`: one
`true` or `false` per operation of that panel that is the superuser's, for the
user who is asking. When the answer is `false`, the panel does not draw the
control and says that only the root user can do it. The rest of the panel stays:
the backup list, the installed version and ontology, the preview of a `move_*`
operation, the import of a hierarchy that is not installed yet. A hierarchy
that is already installed can be ticked only by the superuser, because importing
it again replaces its data. Hiding the control is a courtesy;
the server still refuses the operation.

<!-- door-classes:begin — GENERATED from src/core/update/door_class.ts by `bun run scripts/render_door_classes.ts`; never edit by hand -->

| Operation | Class | Who may run it |
|---|---|---|
| `add_hierarchy.install_hierarchies` | reversible_admin | a maintenance admin |
| `add_hierarchy.reset_hierarchies` | destructive_shared | the superuser, in maintenance mode, with a fresh database backup (or `waive_backup: true`), no update run in flight, no open order of a finished run (an ordered code rollback of this version, an unclosed database restore); a background job checks all of it again when it starts |
| `build_database_version.build_install_version` | reversible_admin | the superuser |
| `build_database_version.build_recovery_version_file` | reversible_admin | the superuser |
| `build_database_version.restore_dd_ontology_recovery_from_file` | destructive_shared | the superuser, in maintenance mode, with a fresh database backup (or `waive_backup: true`), no update run in flight, no open order of a finished run (an ordered code rollback of this version, an unclosed database restore); a background job checks all of it again when it starts |
| `build_database_version.seed_preflight` | read | a maintenance admin |
| `check_config.set_maintenance_mode` | superuser_state | the superuser |
| `check_config.set_notification` | superuser_state | the superuser |
| `config_areas.save_config_areas` | reversible_admin | a maintenance admin |
| `counters_status.get_value` | read | a maintenance admin |
| `counters_status.modify_counter` | reversible_admin | a maintenance admin |
| `counters_status.reconcile_media_counters` | reversible_admin | a maintenance admin |
| `counters_status.repair_all_counters` | reversible_admin | a maintenance admin |
| `database_info.analyze_db` | reversible_admin | a maintenance admin |
| `database_info.analyze_statistics` | reversible_admin | a maintenance admin |
| `database_info.backfill_search_stores` | reversible_admin | a maintenance admin |
| `database_info.consolidate_tables` | reversible_admin | a maintenance admin |
| `database_info.optimize_tables` | reversible_admin | a maintenance admin |
| `database_info.rebuild_db_constraints` | reversible_admin | a maintenance admin |
| `database_info.rebuild_db_functions` | reversible_admin | a maintenance admin |
| `database_info.rebuild_db_indexes` | reversible_admin | a maintenance admin |
| `database_info.rebuild_user_stats` | reversible_admin | a maintenance admin |
| `database_info.recreate_db_assets` | reversible_admin | a maintenance admin |
| `database_info.relation_integrity_report` | read | a maintenance admin |
| `dataframe_control.get_value` | read | a maintenance admin |
| `dataframe_control.run_check` | read | a maintenance admin |
| `dataframe_control.run_fix` | reversible_admin | a maintenance admin |
| `diffusion_server_control.cancel_process` | reversible_admin | a maintenance admin |
| `diffusion_server_control.get_value` | read | a maintenance admin |
| `diffusion_server_control.purge_jobs` | reversible_admin | a maintenance admin |
| `diffusion_server_control.requeue_job` | reversible_admin | a maintenance admin |
| `diffusion_server_control.retry_pending_deletions` | reversible_admin | a maintenance admin |
| `diffusion_server_control.set_scheduler` | reversible_admin | a maintenance admin |
| `error_reports.get_reports` | read | a maintenance admin |
| `export_hierarchy.export_hierarchy` | reversible_admin | a maintenance admin |
| `export_hierarchy.export_hierarchy_json` | reversible_admin | a maintenance admin |
| `export_hierarchy.sync_hierarchy_active_status` | reversible_admin | a maintenance admin |
| `legacy_passwords.migrate` | reversible_admin | the superuser |
| `make_backup.get_dedalo_backup_files` | read | a maintenance admin |
| `make_backup.make_psql_backup` | reversible_admin | the superuser |
| `media_control.get_value` | read | a maintenance admin |
| `media_control.rebuild_media_index` | reversible_admin | a maintenance admin |
| `media_control.set_media_access_mode` | superuser_state | the superuser |
| `menu_skip_tipos.save_menu_skip_tipos` | reversible_admin | a maintenance admin |
| `move_lang.move_lang` | destructive_shared | the superuser, in maintenance mode, with a fresh database backup (or `waive_backup: true`), no update run in flight, no open order of a finished run (an ordered code rollback of this version, an unclosed database restore); a background job checks all of it again when it starts; its dry run (the default): a maintenance admin |
| `move_locator.move_locator` | destructive_shared | the superuser, in maintenance mode, with a fresh database backup (or `waive_backup: true`), no update run in flight, no open order of a finished run (an ordered code rollback of this version, an unclosed database restore); a background job checks all of it again when it starts; its dry run (the default): a maintenance admin |
| `move_tld.move_tld` | destructive_shared | the superuser, in maintenance mode, with a fresh database backup (or `waive_backup: true`), no update run in flight, no open order of a finished run (an ordered code rollback of this version, an unclosed database restore); a background job checks all of it again when it starts; its dry run (the default): a maintenance admin |
| `move_to_portal.move_to_portal` | destructive_shared | the superuser, in maintenance mode, with a fresh database backup (or `waive_backup: true`), no update run in flight, no open order of a finished run (an ordered code rollback of this version, an unclosed database restore); a background job checks all of it again when it starts; its dry run (the default): a maintenance admin |
| `move_to_table.move_to_table` | destructive_shared | the superuser, in maintenance mode, with a fresh database backup (or `waive_backup: true`), no update run in flight, no open order of a finished run (an ordered code rollback of this version, an unclosed database restore); a background job checks all of it again when it starts; its dry run (the default): a maintenance admin |
| `publication_hosts.apply_rules` | reversible_admin | the superuser |
| `publication_hosts.build_kit` | reversible_admin | the superuser |
| `publication_hosts.download_kit` | read | the superuser |
| `publication_hosts.pair_package` | reversible_admin | the superuser |
| `publication_hosts.probe` | read | the superuser |
| `publication_hosts.probe_public` | read | the superuser |
| `publication_hosts.propose_draft` | reversible_admin | the superuser |
| `publication_hosts.propose_probe` | read | the superuser |
| `publication_hosts.push_apis` | reversible_admin | the superuser |
| `publication_hosts.reconcile_media_copy` | reversible_admin | the superuser |
| `publication_hosts.remove_draft` | reversible_admin | the superuser |
| `publication_hosts.remove_host` | reversible_admin | the superuser |
| `publication_hosts.rollback_api` | reversible_admin | the superuser |
| `publication_hosts.save_draft` | reversible_admin | the superuser |
| `publication_hosts.set_host_fields` | reversible_admin | the superuser |
| `reconcile_status.run_reconcile` | reversible_admin | a maintenance admin; the superuser when it APPLIES a reconcile whose definition declares `applyRootOnly` (e.g. media_copy) |
| `register_tools.register_tools` | reversible_admin | a maintenance admin |
| `runtime_info.clear_cache_files` | reversible_admin | a maintenance admin |
| `runtime_info.clear_session_files` | reversible_admin | a maintenance admin |
| `serve_code.build_version_from_git_master` | release_build | the superuser |
| `tool_stores.set_aside` | reversible_admin | the superuser |
| `unit_test.create_test_record` | reversible_admin | a maintenance admin |
| `unit_test.long_process_stream` | reversible_admin | a maintenance admin |
| `update_code.cancel_image_update_request` | update_run | the superuser (starts or withdraws an update run) |
| `update_code.delete_restore_point` | reversible_admin | the superuser |
| `update_code.get_code_update_info` | read | the superuser |
| `update_code.request_image_update` | update_run | the superuser (starts or withdraws an update run) |
| `update_code.restore_code` | destructive_shared | the superuser, in maintenance mode, with a fresh database backup (or `waive_backup: true`), no update run in flight, no open order of a finished run (an ordered code rollback of this version, an unclosed database restore); a background job checks all of it again when it starts — except those open orders: it is their remedy |
| `update_code.update_code` | update_run | the superuser (starts or withdraws an update run) |
| `update_data_version.update_data_version` | destructive_shared | the superuser, in maintenance mode, with a fresh database backup (or `waive_backup: true`), no update run in flight, no open order of a finished run (an ordered code rollback of this version, an unclosed database restore); a background job checks all of it again when it starts |
| `update_ontology.export_to_translate` | read | a maintenance admin |
| `update_ontology.get_ontology_update_info` | read | the superuser |
| `update_ontology.rebuild_lang_files` | read | a maintenance admin |
| `update_ontology.update_ontology` | update_run | the superuser (starts or withdraws an update run) |

<!-- door-classes:end -->

## The catalog

`getMaintenanceWidgets()` builds the ordered descriptor list the client renders,
resolving each label in the application language. `buildMaintenanceDataItem()`
wraps it as the area's single `data` item:

```json
{
  "context": [ { "tipo": "dd88", "model": "area_maintenance", "label": "Maintenance" } ],
  "data": [
    {
      "section_id": null,
      "section_tipo": "dd88",
      "tipo": "dd88",
      "value": [],
      "datalist": [
        { "id": "make_backup", "category": "data", "type": "widget",
          "tipo": "dd88", "parent": "dd88", "label": "Make backup", "value": null },
        { "id": "media_control", "category": "integrity", "type": "widget",
          "tipo": "dd88", "parent": "dd88", "label": "Media access control", "value": null }
      ]
    }
  ]
}
```

### Categories

Every widget carries a `category`; the client groups and filters by it.

| category | what it holds |
| --- | --- |
| `data` | Backups, database version artifacts, the data-version upgrade, hierarchy import/export. |
| `migration` | The bulk transforms — `move_tld`, `move_locator`, `move_to_portal`, `move_to_table`, `move_lang` — and `legacy_passwords`, the conversion of v6 passwords. |
| `config` | Configuration and code: `check_config`, `config_areas`, `menu_skip_tipos`, `update_ontology`, `serve_ontology`, `register_tools`, `update_code`, `serve_code`. |
| `integrity` | `lock_components`, `sequences_status`, `media_control`, `counters_status`, `reconcile_status`, `dataframe_control`, `tool_stores`. |
| `system` | Environment, database info, system info, the runtime panel, the AI models, error reports. |
| `diffusion` | `publication_api`, `diffusion_server_control`. |
| `publication` | `site_builder_status`, `publication_hosts` — the site builder and the separate publication servers. |
| `dev` | The API and SQO test consoles, the unit-test runner. |

## The widgets

The operations each widget registers. A widget with no `apiActions` is a
read-only panel: it reports state through `getValue` or an eager catalog value.

| widget | category | registered actions |
| --- | --- | --- |
| `make_backup` | data | `make_psql_backup`, `get_dedalo_backup_files` |
| `build_database_version` | data | `build_install_version` — compile the install seed from the repository's own sources plus a chosen ontology release (this master's export, a configured master, or the shipped one) and verify it with a fresh install, as a background job into `<private>/seed_builds/` or this checkout; reads no database (same as `bun run seed:build [--from <master>]`, see [the seed](../../development/ts_install_internals.md#the-install-seed)) · `seed_preflight` — what a build needs, each failed check with its fix · download: `GET /dedalo/install/seed_build/<file>` (the newest private build's seed, manifest or `build.json`; maintenance-area callers only) · `build_recovery_version_file` (superuser only) — rebuild the dd_ontology recovery file the offline repair restores from; the file it replaces is kept (the newest 3 generations, `<file>.<time>.prev`), and a build whose ontology looks degraded against the previous file's per-TLD counts (`<file>.counts.json`: rows left out, `dd` empty, a TLD emptied, a TLD shrunk below half) is refused and leaves the file untouched — `accept_shrink: true` lets a shrink through, never an emptied TLD; the panel's button [asks for it](#rebuilding-the-recovery-file-over-a-refused-shrink) · `restore_dd_ontology_recovery_from_file` |
| `update_data_version` | data | `update_data_version` |
| `export_hierarchy` | data | `sync_hierarchy_active_status`, `export_hierarchy` (an explicit list of section tipos of ACTIVE hierarchies; the core `lg` is refused), `export_hierarchy_json` (writes the `hierarchy.json` manifest: active hierarchies + the sha256 of the data files present) — everything lands in the engine's own `install/import/hierarchy`, the directory `add_hierarchy` imports from; see [moving a hierarchy between installations](../../administration/install_new_hierarchies.md#moving-a-hierarchy-between-installations) |
| `add_hierarchy` | data | `install_hierarchies`, `reset_hierarchies` — import + activate the selected TLDs; `reset` is the destructive re-import (Import with an installed TLD ticked, behind an acknowledged warning; optional `waive_backup`). `getValue` also answers `root_profile_grants`, read only: the hierarchies on which the profile of root has level `2`, that profile and how many other users have it ([why](../ontology/hierarchy.md)); `null` when root has no profile or the list could not be read |
| `move_tld`, `move_locator`, `move_to_portal`, `move_to_table`, `move_lang` | migration | one transform action each, named after the widget; the panel value carries the explanation body and the JSON definition files to pick from, so both halves of the `getValue` pair are wired |
| `check_config` | config | `set_maintenance_mode`, `set_notification` |
| `config_areas` | config | `save_config_areas` |
| `menu_skip_tipos` | config | `save_menu_skip_tipos` |
| `update_ontology` | config | `get_ontology_update_info`, `update_ontology` — PULL: replace the selected (common/shared) ontologies from a master; the local ontology is kept · `export_to_translate`, `rebuild_lang_files` — closed by design, always refused: this engine's labels are files of the code |
| `serve_ontology` | config | *(read-only panel)* — SERVE: whether other installations can pull from here (`IS_AN_ONTOLOGY_SERVER`, the access codes in `ONTOLOGY_SERVERS`, `DEDALO_CORS_ALLOWED_ORIGINS`) and the endpoint they register |
| `register_tools` | config | `register_tools` |
| `update_code` | config | `get_code_update_info`, `update_code`, `restore_code`, `delete_restore_point` — PULL: install a release from a code server · `request_image_update`, `cancel_image_update_request` — the same for a Docker installation: leave or withdraw the request that the Docker host attends |
| `serve_code` | config | `build_version_from_git_master` — SERVE: the code-server readout and the release builds; catalogued only on a code server or the `development` entity |
| `legacy_passwords` | migration | `migrate` — the accounts still on a Dédalo v6 password (reversible AES, refused by the login) and their conversion to Argon2id with the v6 key values the administrator types; dry unless `execute:true`, in batches; the same door as `bun run dedalo:migrate-passwords`. `getValue` is the count. No password value, plaintext or typed key is ever answered or logged. Every batch, dry or executed, is recorded in the [activity log](../system/logger.md) by the door itself — `SAVE` on `dd88`, `action: 'legacy_passwords.migrate'`, the actor, `execute`, the converted user `section_id`s and the counts (never a credential); the batches of one click share one `run_id` |
| `lock_components` | integrity | *(area-level action — see the dispatch table)* |
| `sequences_status` | integrity | *(read-only panel)* |
| `media_control` | integrity | `get_value`, `set_media_access_mode`, `rebuild_media_index` |
| `counters_status` | integrity | `get_value`, `modify_counter`, `repair_all_counters`, `reconcile_media_counters` |
| `reconcile_status` | integrity | `run_reconcile` — the one door onto the cross-store reconcile registry (`src/core/reconcile`): lists every registered reconcile with its last verdict and runs one, dry unless `apply:true` |
| `dataframe_control` | integrity | `get_value`, `run_check`, `run_fix` — and NO module `getValue`, so the panel loads nothing (WC-071); `run_check` reports per-table `coverage` and can never claim a completeness it did not earn (WC-072) |
| `tool_stores` | integrity | `set_aside` (superuser only) — the directories where tools keep their files (the export files of `tool_export`) and which installation each belongs to. When one belongs to another installation, `set_aside` moves its content to a `.set_aside-…` directory inside it and claims it for this installation; it deletes nothing, and refuses a store written to in the last hour ([when to use it](../../install/troubleshooting.md#the-export-storage-directory-is-not-usable)) |
| `database_info` | system | `analyze_db`, `analyze_statistics`, `optimize_tables`, `consolidate_tables`, `recreate_db_assets`, `backfill_search_stores`, `rebuild_db_indexes`, `rebuild_db_functions`, `rebuild_db_constraints`, `rebuild_user_stats`, `relation_integrity_report` |
| `environment`, `system_info` | system | *(read-only panels)* — `system_info` also says whether the media folders have the hard links Dédalo requires |
| `runtime_info` | system | `clear_cache_files`, `clear_session_files` — see below |
| `ai_models` | system | *(read-only panel)* — each local AI model the transcription tool uses: whether it is installed and its files are whole, and its size on disk. The transcription tool downloads and repairs them |
| `error_reports` | system | `get_reports` |
| `publication_api` | diffusion | *(read-only panel)* |
| `diffusion_server_control` | diffusion | `get_value`, `cancel_process`, `requeue_job`, `purge_jobs`, `set_scheduler`, `retry_pending_deletions` |
| `site_builder_status` | publication | *(read-only panel)* — whether the site builder is configured and answers, its drivers, and its latest publications |
| `publication_hosts` | publication | `apply_rules`, `probe`, `probe_public`, `push_apis`, `rollback_api`, `reconcile_media_copy`, `set_host_fields`, `remove_host` · the setup of a new host: `propose_probe`, `propose_draft`, `save_draft`, `remove_draft`, `build_kit`, `download_kit`, `pair_package` — all root-only; `getValue` reports whether each host's secrets are present, never their values; a host is added by completing its saved draft with the sealed pairing package (`pair_package`), or by the pairing command on the work host ([operator page](../../install/publication_host_manual.md#pair-it-with-the-work-system)) |
| `dedalo_api_test_environment`, `sqo_test_environment` | dev | *(interactive consoles)* |
| `unit_test` | dev | `create_test_record`, `long_process_stream` (development servers only: both refused unless `DEDALO_DEV_MODE` is on) |

The **runtime panel** (`runtime_info`) reports the running
engine's version, pid, memory and uptime, and offers real cache and session
clears. The cache clear runs the engine's invalidation hub, so it drops every
registered in-memory cache — including the UI-label dictionaries, which is what
makes a label deploy visible without a restart. The other Dédalo processes on the same
database drop theirs too.

### What the address moves carry

`move_tld` (renames section and component tipos), `move_locator` (moves a section's records into
another section, at new ids) and `move_to_portal` (moves some fields of a record into a new record
that the first one links to) change the address of stored data. Everything that uses the address moves
with it:

- the records, and every locator that points at them, wherever it is stored;
- the Time Machine: the history of each field, and the whole-record copies that recover a deleted
  record;
- the addresses inside the marks of a text (a person, a note, a reference);
- the permissions a profile grants on the section, and the list of records a user is limited to;
- the media files, with the file names the records store;
- the counters and the pending tasks;
- for `move_tld` and `move_locator`, the public copies under the old address: each moved record that was
  published owes an unpublish there, run after the change is committed. What the public database does not
  confirm waits in the pending-unpublish queue. The report counts it as `unpublish_old_address`.

Run the dry run first: it lists the same changes, media files included, and writes nothing.

**What a move refuses.** Nothing is written, and the message names the record or the file, when:

- `move_tld` would put two values at one address: two fields renamed to one that a record uses both
  of, a new tipo a record already uses, or two sections renamed to one that share an id (two fields of
  links can be [declared one](#two-link-fields-that-become-one));
- an entry of `move_tld` asks in `perform` for something the tool does not do: it knows `replace_tipo`,
  `update_dataframe` and `merge_links`;
- a media file would take the name of another file, its new component is not a media component of the
  same type, or a media job is still running;
- the records have files and the media folder is empty (its volume is not mounted);
- a file to rename lies behind a link that leaves its media type folder, or a media folder cannot be read.

`move_to_portal` runs each entry of the file on its own. An entry that maps a component without a valid source
or target is not run, and the message names it; **the other entries are applied**. The dry run shows the same
message: correct the file before you run it.

`move_to_portal` leaves a single record as it was, and names it, when a value it would move has qualifiers
(a dataframe) that the file does not map: add their mapping and run it again. When a field that stays has
qualifiers in the same place, they stay with it: only those of the fields that move go to the new record. A record whose mapped fields
are all empty gets no new record.

#### Two link fields that become one

Two fields of links may be one field in the new model. Say so on **each** of their entries, with
`merge_links`:

```json
{"old": "qdp506", "new": "tch507", "type": "component", "perform": ["replace_tipo", "merge_links"]},
{"old": "qdp507", "new": "tch507", "type": "component", "perform": ["replace_tipo", "merge_links"]}
```

A record that uses both keeps both lists in the new field: first the links the new field already had, then
those of each entry, in the order of the file. A link that is in two lists is stored once. The items whose
number is already taken get a new one, and their qualifiers (dataframes) stay with them. The copies that
recover a deleted record change in the same way. The report has one `merge_links` line per table, in the
dry run too, with how many records keep two lists and some of their names.

Only lists of links are joined. Text, dates, numbers and the links to a parent are still refused, and so is
a pair where one of the entries does not say `merge_links`.

In the Time Machine, the history of both fields becomes the history of the new one, and each version keeps
the list it was saved with. **Restoring one of those versions brings back only the list of the field it came
from**: the links of the other field leave the record. They are still listed in
the versions that came from the other field: add them back by hand.

**Media files** are renamed after the database change is committed. If the server stops before they are
all renamed, the rest are renamed at its next start; until then another move is refused.

**Permissions.** When a profile already has a permission on the new address, that one stays and the
report counts the other as `grant_not_carried`. Review those profiles afterwards.

**What a move does not carry:**

- **The new publication.** The moved records are not published at their new address: publish the moved
  sections again. The old copies are removed only while the diffusion map still names the old section, so
  run the move **before** you take the old section out of the diffusion ontology.
- **Images inside a rich text.** Run *Maintenance → Reconcile status*, `rich_text_images`
  ([what it does](../../install/upgrading.md)).

### Records an older "delete data" moved out of their project

In earlier v7 releases, deleting a record's data (the delete mode that keeps the
row) reset its project filter to the configured default project for every
user. A curator whose projects did not include the default one then lost the
record: it disappeared from their lists and they could no longer open it.

The `wiped_filter_projects` reconcile in `reconcile_status` finds those records
and puts their projects back:

- **Dry run** (the default) lists each record whose project filter still holds
  exactly what the old wipe wrote — one locator on the default project, without
  an item id — with the projects its Time Machine history held before the wipe.
  A record whose filter was edited since is not listed.
- Each listed record has a status: `restorable`; `project_missing` (a project
  it held no longer exists — it is still restored, and should be re-filed by
  hand); or `unrecoverable` (its history holds no earlier projects — it is
  never written, because a project is never guessed).
- **Apply** (anyone the maintenance rule admits) restores the recoverable records one by one, each
  re-checked under a row lock and recorded in the Time Machine. A second apply
  lists only the `unrecoverable` records.

It is never scheduled and never applied automatically: it changes which users
can reach a record, so the decision stays with the operator.

### Rebuilding the recovery file over a refused shrink

`build_recovery_version_file` refuses to replace the recovery file when a TLD holds less than half the
rows the previous file had, or when the previous counts cannot be read (`maintenance.recovery_shrink`;
`details.lost` says which). The **Create 'dd_ontology_recovery.sql' file** button then asks a second
question that names what would be lost. If the reduction is intended, **Continue** builds the file; the
one it replaces is kept beside it. An API caller sends the same request with the waiver:

```json
{
	"dd_api": "dd_area_maintenance_api",
	"action": "widget_request",
	"prevent_lock": true,
	"source": {
		"type": "widget",
		"model": "build_database_version",
		"action": "build_recovery_version_file"
	},
	"options": { "accept_shrink": true }
}
```

An emptied TLD and rows that would be left out are refused with the waiver too, and the button does not
ask about them (`maintenance.action_failed`).

### The Register tools panel

`register_tools` is the one config widget that reports a DISCREPANCY rather than
a setting, so it is worth knowing how to read it. Each row joins the two sides
the importer reconciles: the registry record (dd1324) and the tool's directory.
Two version columns follow from that — **Installed** (the registry) and
**Version** (what the directory's `register.json` declares) — and the panel
classifies every row as one of:

| state | what it means | what fixes it |
| --- | --- | --- |
| *(none)* | registered, on disk, versions agree | — |
| outdated | the files ship a version the registry does not have | *Register tools* |
| not registered | a tool directory with no registry record | *Register tools* |
| missing on disk | a registry record whose directory is gone | delete the record, or restore the files |

A sentence above the table names the affected tools and the remedy, and the
subsystem card in the maintenance map carries the same verdict — both read one
classification served with the panel data, so the map can never report health
over a panel showing drift.

The button writes the **Active** box of every row the panel sent. A registered tool
that the request does not name keeps the state it has; a tool registered for the
first time takes the one its `register.json` declares.

!!! note "The registry is what runs"
    Tool metadata is served from the registry, not by re-reading `register.json`
    — see [register.json](../../development/tools/register_json.md) for what that
    means when you edit a tool.

!!! note "Some operations are closed by design"
    A handful of registered methods refuse deliberately, with the error
    `maintenance.widget_unavailable` (HTTP 503) naming the reason — this engine
    has nothing for them to do. The refusal is loud and named; it is never a silent
    no-op.

!!! warning "Extend a widget in its own module"
    When you add an operation to a widget, add it to **that widget's**
    `apiActions` — nowhere else. If you do not, `dispatchWidgetRequest` rejects
    it at gate 4 with `tool.method_not_allowed`.

### Runtime state the widgets write

`check_config`, `config_areas`, `menu_skip_tipos` and `media_control` persist
their changes to the **server-state store** (`../private/ts_state.json`, via
`src/core/resolve/server_state.ts`) rather than to `../private/.env`, which is
append-only and therefore cannot hold a UI-settable value. The store holds
maintenance mode, the login notification, the area deny/allow
lists, the menu skip tipos and the media-access override. A `null` entry means
"no override" — the static configuration wins.

## How it fits with the rest of Dédalo

- **[area](area.md) / [Menu](../ui/menu.md)** — `area_maintenance` is one of the
  root menu areas, reachable only by the principals the maintenance rule admits
  (above). It cannot be removed by the `areas.deny` list: the area is guarded
  in the deny filter itself, and the `config_areas` widget refuses to save it.
- **[Ontology](../ontology/index.md)** — `update_ontology` rewrites `dd_ontology`,
  the active schema; `register_tools` imports the tool nodes.
- **[Media protection](../../administration/configuration/media_protection.md)** — the `media_control`
  widget sets the media-access mode and rebuilds the media publication index.
- **[The diffusion engine](../../diffusion/native_engine.md)** — what
  `publication_api` and `diffusion_server_control` inspect and drive.
- **[Creating tools](../../development/tools/creating_tools.md)** — the tools
  subsystem `register_tools` imports into. Widgets are a *different* extension
  surface: no register file, no tool paths — one module and one import line.
- **[SQO](../../api/sqo.md)** — the query format the SQO test console exercises.

## Related

- [area](area.md) — the area reference.
- [Areas](index.md) — the family index.
- [dd_area_maintenance_api](../../api/classes/dd_area_maintenance_api.md) — the
  API-class reference.
- [Ontology](../ontology/index.md) — the active schema `update_ontology` rewrites.
- [Media protection](../../administration/configuration/media_protection.md) — configured by the
  `media_control` widget.
- [The diffusion engine](../../diffusion/native_engine.md) — driven by the
  diffusion widgets.
- [Creating tools](../../development/tools/creating_tools.md) — the tools subsystem.
- [Architecture overview](../architecture_overview.md) — areas → sections →
  components → data.

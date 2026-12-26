# WC-2026-12-23-maintenance-panel-capabilities — every maintenance panel is told which of its actions its user may run

- **Date:** 2026-12-23 (RDA-251, the rest of its class).

## Shape before

Only `serve_code` (`capabilities.build_release`), `build_database_version` (`capabilities`) and
`legacy_passwords` (`can_migrate`) said it. `make_backup`, `update_code`, `update_ontology`,
the five `move_*` and `add_hierarchy` drew their controls for every maintenance administrator,
and the door refused everyone but the superuser. `check_config` and `update_data_version`
decided from the page flag `is_root`, a second copy of the rule.

## Shape after

- `capabilities: { <action>: boolean }` on the value of every widget that has an action whose
  door is the superuser's: in `get_widget_value` `data`, and in the catalog's eager `value`
  (area read, `datalist[].value`). One key per such action, no other key; `serve_code` keeps
  its `build_release` beside it. A value that is `null` stays `null`; a widget without such an
  action is byte-unchanged.
- The answer is the door table's (`src/core/update/door_class.ts` `doorCapabilities`), stamped
  in one place (`widgets/registry.ts` `withCapabilities`). For an action with a dry run it is
  about the real run: a `move_*` preview stays any maintenance administrator's.
- The client (`area_maintenance/js/door_capability.js`) draws no control for an action answered
  `false` and says that only the root user can do it. In `add_hierarchy` an installed hierarchy
  cannot be ticked (ticking it is a re-import); a new one still can.
- Unchanged: `publication_hosts` and `media_control` `is_root`, `legacy_passwords`
  `can_migrate`, `reconcile_status` `can_apply` (its rule depends on the reconcile). The first
  three are held equal to their door's rule by the gate.
- A projection, never the enforcement: `enterDoor` refuses as before.

## Reason

A control the server can only refuse is not a control.

## Fixture interaction (DEC-14b)

None: `widgets_differential` compares the catalog without `value`. Gates:
`test/unit/maintenance_door_doc_table_native.test.ts` leg 5 (every widget action, `false`
exactly where `enterDoor` refuses a granted administrator) and the client suite
`test_door_capability` (every control of every panel used, the requests read).

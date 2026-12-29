# WC-2026-12-28-maintenance-tool-stores-widget — the `tool_stores` maintenance widget is TS-ONLY (no PHP twin)

- **Date:** 2026-12-28 (owner request: an administrator action for an export store that
  names another installation).
- **Decision:** — (DEC-12 gates: `test/unit/tool_stores_widget_native.test.ts`, the client
  suite `test_tool_stores.js`).
- **Shape before:** no widget. A store claimed under another database name answered
  `export.store_unavailable` at every door, and the only way out was a shell.
- **Shape after:** the maintenance catalog gains one block, `id: 'tool_stores'`, category
  `integrity`, label key `tool_stores`, at the end of `CORE_WIDGET_MODULES`.
  - **`get_widget_value`** (any maintenance admin) → `{ stores: [{ tool, state, path, owner,
    entries, last_activity, in_use, set_aside }], capabilities: { set_aside } }`. `state` is
    `ready` | `absent` | `other_install` | `not_owned` | `misplaced` | `unusable`. `owner`
    (the marker's opaque fingerprint), `entries`, `last_activity` and `in_use` are filled for
    `other_install` only; `set_aside` lists the directories earlier runs left.
  - **`widget_request` `set_aside`** (the superuser), options `{ tool, owner }` — the owner
    the panel showed. Answer `data`: `{ path, moved, stores }`. `maintenance.action_refused`,
    nothing changed, when the tool keeps no store, `owner` is missing or no longer the
    store's, the state is not `other_install`, or any export, ended or not, was written in the last hour. A `misplaced` store answers
    `export.store_unavailable`, as every export door does.
- **Tool contract:** `ToolServerModule.artifactStore?` (`src/core/tools/module.ts`), so `src/`
  names no tool. A reserved key: never an `apiActions` name.
- **Unchanged:** every export door still refuses a store that names another installation. The
  engine cannot tell a renamed database from two installations sharing a directory, so it
  never claims one by itself.
- **Gate reconciliation** (the WC-018 TS-only pattern): `widgets_differential`
  (`TS_ONLY_WIDGET_IDS`) and `dedalo_files_differential` (`isTsOnlyEntry`). NO re-harvest.

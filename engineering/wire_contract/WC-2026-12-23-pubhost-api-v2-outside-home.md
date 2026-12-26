# WC-2026-12-23-pubhost-api-v2-outside-home — API v2's code and `v2.env` leave the state root; its start limit is 40 s

- **Date:** 2026-12-23 (owner decisions 2026-12-23, items 15 and 16).
- Code: `publication/host_agent/src/provision/layout.ts` (`apiV2Root`, `V2_ENV_FILE_NAME`), `v2_move.ts`
  (what is moved, in which order), `v2_move_io.ts` (the doors), `plan.ts` / `apply.ts`, `render/unit_v2.ts`,
  `src/config.ts` (`V2_ROOT`, `V2_ENV_FILE`: derived, no key), `src/routes/status.ts`.
- Related: engineering/PUBLICATION_HOST_SPEC.md §3.

## Shape before

`<state_root>/publication_api/v2/{releases/<id>/, shared/v2.env, staging/, current, scratch}` (the links in
`links/` after v7.0.0-beta.10): in the home layout, under the site's home. The v2 unit:
`StartLimitIntervalSec=300`, `StartLimitBurst=5`.

## Shape after

- `<host_base>/api_v2/<instance>/{releases/<id>/, staging/, links/{current,scratch}}`: root 0755, the three
  below it the agent's.
- `<config_base>/<instance>/v2.env`: root:root 0600. The units' `EnvironmentFile=`.
- `<state_root>/publication_api/` holds v1 only.
- The v2 unit: `RestartSec=3`, `StartLimitBurst=5`, `StartLimitIntervalSec=40` = 5 x (3 + 5).
- The agent unit gets one more `ReadWritePaths=`: the v2 root. No new privilege, port, key or command.
- `GET /v1/status` `disk.state_root_free_bytes`: same key; where v2 is served, the smaller of the free bytes of
  the state root's filesystem and of the v2 releases' (they may differ now).
- `provisioned` actions: `v2-env-move`, `v2-release-move`, `v2-current-move`, `v2-tree-retire`.

## Existing hosts

`provision apply` moves them (the spec section has the order and the refusals). An older agent reads the old
places: going back needs `v2.env` copied back and v2 pushed again. The SELinux module's body does not change;
the rule for the old tree is removed and the one for the new tree added.

## Gates

`publication/host_agent/tests/provision_apply.test.ts` (the move, both layouts, both link places, stopped after
every action), `tests/provision_host_io.test.ts` (the real doors), `tests/provision_render_units.test.ts` (what the
units read, the start limit), `tests/provision_selinux_module.test.ts` (the rules), `tests/init_observe.test.ts`
(init on a host not yet moved), `tests/status.test.ts`.

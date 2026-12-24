# WC-2026-12-23-nightly-owes-its-release-steps — the code manifest sends a nightly the plan of the release it names; the code-server panel compares release identities

- **Date:** 2026-12-23 (RC deep re-audit RDA-717, RDA-718).
- **Code:** `src/core/update/release_plans_wire.ts` (`wirePlansAbove`), `src/core/update/code_manifest.ts`,
  `src/core/update/run/plan.ts`, `src/core/update/run/verify.ts`, `src/core/update/status.ts`,
  `src/core/area_maintenance/widgets/serve_code.ts`.

| Site | Before | After |
|---|---|---|
| `get_code_update_info` `plans` | the releases strictly above the asker's triple | the same, plus the asker's own triple when `options.release` is a nightly (`X.Y.Z-dev`) of it. An older consumer ignores a plan it does not walk |
| the update run `X.Y.Z-dev` → `X.Y.Z` or later | walked no step of X.Y.Z | runs its `data`, `schema` and `ontology` steps; they count for the rollback rule |
| the update run to a nightly | could run the `data` step of the release it names | leaves that step for the tag |
| `serve_code` `code_server.advertises.rungs` | one row per catalog triple | plus one row for a prerelease and one for the nightly of the running triple (`for_version` is then a release identity) |
| `serve_code` check `release_version_matches_ref` | `warn` when the tag equals the data version | `warn` when the tag is not newer than the running release |
| `serve_code` check `advertised_url_reachable` | probes stable archives only | probes the newest archive of any channel the server exposes |

**Addendum 2026-12-24 (RDA-1735).** `get_code_update_info` leaves out the nightly of the asker's own triple when the
asker runs a prerelease of it and the release has a `data` step; the update run refuses that target
(`coordinates.rule` `data_ahead`). The database already stands at that release's data version, the nightly's code below it.

- **Gates:** `test/unit/code_manifest.test.ts`, `test/unit/update_run_state_machine_native.test.ts`, `test/unit/update_run_start_native.test.ts`,
  `test/unit/rollback_predicate_native.test.ts`, `test/unit/update_status_native.test.ts`.
- **Fixture interaction:** none.

# WC-2026-11-28-unpublish-delete-chunked — the unpublish DELETE is chunked, one transaction per target

- **Date:** 2026-11-28 (RCD-14, rc delta audit 2026-11-27).
- **Decision:** none new — the writer's own bounded-IN-list law (`DELETE_BATCH_IDS = 500`,
  `src/diffusion/writers/mariadb_sql.ts`) applied to the record-delete executor.
- **Shape before:** `executeSqlDeleteTargets` (`src/diffusion/targets/mariadb/delete_record.ts`)
  spelled every section id of a target as ONE `DELETE … WHERE section_id IN (?, …)`. The
  public-tier reconcile apply (`unpublishGhosts`) hands every ghost of a (table, section) to one
  call, so past 65,535 ids MariaDB refused the statement (ER_PS_MANY_PARAM, errno 1390): every
  apply reported the target in `failed`, `applied` stayed 0, the rows stayed public for good.
- **Shape after:** the ids go in chunks of `DELETE_CHUNK_IDS` (500) inside ONE MariaDB
  transaction per target. The target is confirmed (`deleted`, then its markers withdrawn) only
  when every chunk succeeded; a failing chunk rolls the earlier ones back, so the target is never
  half-removed — it lands in `errors` (dd1758 pending / reconcile `failed`) and the retry re-runs
  the same idempotent DELETE. Unchanged: errno 1146/1049 tolerance, the shared delete-door fence,
  the per-statement lock-wait bound, the result shape, the reconcile report shape.
- **Gate reconciliation:** `test/unit/diffusion_delete_chunked_native.test.ts` (suite MariaDB,
  `dedalo_ts_zzdelchunk_*` scratch tables): C1 70,001 source ghosts and C2 70,001 global ghosts
  through the real `unpublishGhosts` — all removed (red before: errno 1390); C3 a third-chunk row
  locked by another session — not confirmed, no row removed, retry removes all. Existing delete
  and reconcile gates unchanged and green. No parity gate reads this door; no fixture change.

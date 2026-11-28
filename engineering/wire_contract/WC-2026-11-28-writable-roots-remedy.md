# WC-2026-11-28-writable-roots-remedy — the writable-roots manifest carries the plan's places; the boot refusal names the remedy that fixes the cause

- **Date:** 2026-11-28 (RC delta audit RCD-33).
- **Decision:** owner ruling C32 (2026-11-13, the writable roots) — amended; no new ruling needed: the
  audit's own recommendation "state the supported way to change a root".
- **Shape before:** `dedalo-writable-roots.json` = `{format: 1, instance, stamp, read_write_paths,
  refresh}`. A configured path outside every root refused the boot (exit 78) with ONE remedy for every
  cause: "Re-render the units from the install's plan as root — `<refresh>` — … (or move the path back
  under a listed root in .env)". The re-render reads the FROZEN plan, never `.env`, so for a
  `MEDIA_PATH` / `DEDALO_BACKUP_DIR` / `SERVER_UNIX_SOCKET` moved in `.env` it rendered the same roots:
  exit 78 → re-render → exit 78, the instance down until the operator guessed the revert.
- **Shape after:** the manifest gains `planned: {MEDIA_PATH, DEDALO_BACKUP_DIR, SERVER_UNIX_SOCKET}`
  (the plan's values; `format` stays 1 — additive: an engine before this entry ignores the key, and a
  manifest without it parses with `planned = {}`; a `planned` that is not a map of absolute paths is
  malformed → fail closed). The refusal still names every outside path and the roots, then one remedy
  per class (`src/config/writable_roots.ts violationClass`):
  - **moved** (a planned key whose value is not the plan's): `<KEY> is an install answer (the plan puts
    it at <p>; the units, the web server and the backup units follow the plan, and a re-render renders
    that place again, never .env): set <KEY>=<p> in .env again — to use other storage, mount it at <p>`;
  - **unrendered** (a planned key at the plan's value, still uncovered — units older than the release's
    roots): `… re-render them as root — <refresh>` — the ONLY class that names the re-render;
  - **unplanned** (any other path, or any path under a manifest without `planned`): `Move <labels> back
    under a listed root in .env (or mount the other storage under one): the units' roots are rendered
    from the install's plan, not from .env, so a re-render cannot open a new place`.
  The line ends `Then start the instance again`. The supported way to put media or backups on other
  storage is a mount at the planned place (the web server site, the backup units and the proxy socket
  are rendered from the plan too — opening a moved `.env` path in the unit alone would split them).
- **Reason:** a refusal whose printed remedy cannot fix the cause keeps a heritage instance down.
- **Gate reconciliation:** TS-only; no parity gate or fixture touched (no re-harvest). Gates:
  `install_state_boot` (RCD-33 block: each class, the legacy manifest, malformed `planned`, the engine's
  keyed paths) and `install_host_render_tripwire` (i: `planned` = the render's places = `PLANNED_KEYS`;
  a re-render of the same answers is byte-equal and the moved-MEDIA_PATH refusal names the plan's value,
  not `refresh`); `docs_manual_install_tripwire` holds the hand-install manifest block.

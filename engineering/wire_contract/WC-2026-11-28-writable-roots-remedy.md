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
  per class (`src/core/install/writable_roots.ts violationClass`):
  - **moved** (a planned key whose value is not the plan's): `<KEY> is an install answer (the plan puts
    it at <p>; the units, the web server and the backup units follow the plan, and a re-render renders
    that place again, never .env): set <KEY>=<p> in .env again — to use other storage, mount it at <p>`.
    Under a manifest without `planned` (a 2026-11-14..11-27 render) a planned key is **moved** too,
    its value unknown: `<p>` reads `the value the install wrote` / `that place`, and the sentence
    ends `(this manifest predates the plan's places, so it cannot name that value: re-render the
    units as root — <refresh> — and the next start names it)` — the re-render writes `planned`;
  - **unrendered** (a planned key at the plan's value, still uncovered — units older than the release's
    roots): `… re-render them as root — <refresh>` — the only class whose remedy IS the re-render.
    Defensive: a render writes `planned` and `read_write_paths` from the same answers, so a rendered
    manifest never holds it; only a hand-edited one or a future release whose roots narrow;
  - **unplanned** (a path with no planned key — an export / IO / geoip dir…): `Move <labels> back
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
- **Addendum (2026-11-28, RCD-33 review):** a manifest without `planned` (or with only some of
  `PLANNED_KEYS` — `manifestCarriesPlan`) also changes the update run's `host_units` post-verify:
  templates current → new state `manifest_predates_plan` `{path, refresh}` (was `current`), `ok`
  with `offer: <refresh>` and a detail naming the manifest — the templates alone never showed the
  manifest stale, so the re-render that writes `planned` was never offered. Gates:
  `install_state_boot` (legacy manifest names the re-render; with `planned` it does not),
  `update_run_state_machine_native` (readHostUnitsState legacy manifest → `manifest_predates_plan`;
  the predicate offers it).
- **Addendum (2026-12-24, RDA-897):** the media tree is judged where its links lead. `MEDIA_PATH`
  and each entry directly under it that is a symbolic link to a directory are resolved, and a target
  outside the roots (as written and as resolved) is refused like any other path, a fifth class,
  **linked**: the line names `MEDIA_PATH/<type> (a symbolic link to <target>)` and the remedy
  `replace the link with a mount of that volume at <media>/<type>`. Before, the start was accepted and
  every write into that folder failed. Gate: `install_state_boot` (RDA-897 case).
- **Addendum (2026-12-24, RDA wave 4):** an instance installed by hand (`stamp: "manual"`) has no
  install record, so the verb refuses it: where a sentence above names the re-render, its refusal
  says instead to write the server drop-in and the manifest again from the manual page
  (`docs/install/manual_install.md#manual-host_units`). A manifest that cannot be read or parsed
  hides which kind it is: both remedies are named. Every "re-render" sentence now reads
  `re-render the units as root — <refresh>`. Gate: `install_state_boot`.

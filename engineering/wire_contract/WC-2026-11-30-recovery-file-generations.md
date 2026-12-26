# WC-2026-11-30-recovery-file-generations — the recovery-file build keeps generations, refuses a degraded slice, and is the superuser's

- **Date:** 2026-11-30 (RC deep audit RCX-296; workstream W9).
- **Shape before:** `build_database_version.build_recovery_version_file` (any admin the door
  class admitted) rebuilt the ONE dd_ontology recovery slot from whatever dd_ontology held —
  a build over a damaged ontology answered `ok` and replaced the file the offline repair
  (`ontology_recover`) swaps back. Rows the slice left out (identifier grammar) were named but
  the build still went on.
- **Shape after:**
  - the action throws `perm.superuser_required` for any principal but the superuser;
  - new option `accept_shrink` (boolean, default false);
  - the slice is judged against the previous file's `<slot>.counts.json` (rows per TLD) before
    pg_dump. ON THE WIRE (corrected 2026-11-30, W9 review2 S3-9 — the earlier text gave the
    internal outcome): a refusal is envelope v2 `ok:false`, `error.code`
    `maintenance.action_failed` (500, public), `error.message` = "Error. The recovery file was
    NOT rebuilt: the current ontology looks degraded (<reasons joined by '; '>)" — there is no
    top-level `msg` and no `errors` key. Each reason is prefixed `dd_ontology_recovery: ` — `N row(s) would be left out (run reconcile ontology_identifiers
    first)`, `the dd TLD has no rows`, `the <tld> TLD has no rows (the previous recovery file
    held N)`, `the <tld> TLD shrank from A to B rows (accept_shrink to rebuild anyway)` (below
    0.5 of the previous count; waived by `accept_shrink`, the others never). The slot is untouched.
  - an accepted build renames the file it replaces to `<slot>.<mtime>.prev` (+ its manifest),
    keeps the newest 3, then publishes the new file and writes its manifest.
- **Compatibility:** a slot with no manifest (built before this) is judged on its own lines
  only; its first rebuild writes the manifest. The left-out-rows case changed from an ok
  answer naming the rows (`errors` lines) to this thrown `maintenance.action_failed` (`ontology_recovery_file_native` SURF-1 leg edited deliberately).
- **Gates:** `test/unit/ontology_recovery_generations_native.test.ts` (refusal lines, generation
  rotation + pruning, degraded refused with the slot byte-identical, emptied TLD refused even
  with accept_shrink, accepted shrink keeps a generation, non-superuser refused).
- **Fixtures:** none.
- **Addendum 2026-11-30 (W9 review2 S3-13/14/15):** a counts manifest that EXISTS but cannot be
  read (a torn write) adds the refusal reason `dd_ontology_recovery: the previous counts
  manifest cannot be read (<path>: <error>) — the shrink guard cannot judge this build
  (accept_shrink to rebuild anyway)` (same `maintenance.action_failed` envelope); a MISSING slot
  manifest is replaced by the newest generation's `.counts.json`. Publishing: the manifest is
  written to a per-session temp sibling and fsynced BEFORE the slot is touched; the replaced file
  is HARD-LINKED aside as the generation and the built file renamed over the slot (the slot is
  never absent); generations are pruned last. Gates: the same file (torn → refused, deleted →
  generation fallback, unserializable counts → slot/manifest/generations untouched, failed
  replace → old slot in place, door slot repointed into scratch).
- **Addendum 2026-12-24 (RDA-1399):** the two waivable reasons end `(to rebuild anyway, send this
  action with options.accept_shrink true from the API test environment panel)` instead of
  `(accept_shrink to rebuild anyway)`: the panel's button cannot send the option, and nothing said how to.
- **Addendum 2026-12-24 (RDA-1399, the panel half):** a refusal that `accept_shrink` WOULD lift has
  its own code: `maintenance.recovery_shrink` (409, public), `details.lost` = its reasons joined by
  `; ` (no `dd_ontology_recovery: ` prefix), `error.message` = `The recovery file was NOT rebuilt:
  <lost>. To rebuild it anyway, …`. The reasons no longer end in a "to rebuild anyway" parenthesis.
  With a reason the waiver does not lift it stays `maintenance.action_failed`. On the new code the
  panel asks a second question naming `details.lost` and re-sends with `accept_shrink: true`.
- **Addendum 2026-12-24 (RDA-1353):** `restore_dd_ontology_recovery_from_file` replaces a standing
  `dd_ontology_recovery` table (it failed on every run after the first, and on the table the install
  seed ships); a file that does not load leaves the standing table as it was.

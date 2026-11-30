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
    pg_dump: refusal = `ok:false`, `msg` "Error. The recovery file was NOT rebuilt: the current
    ontology looks degraded", one `errors` line per reason, each prefixed
    `dd_ontology_recovery: ` — `N row(s) would be left out (run reconcile ontology_identifiers
    first)`, `the dd TLD has no rows`, `the <tld> TLD has no rows (the previous recovery file
    held N)`, `the <tld> TLD shrank from A to B rows (accept_shrink to rebuild anyway)` (below
    0.5 of the previous count; waived by `accept_shrink`, the others never). The slot is untouched.
  - an accepted build renames the file it replaces to `<slot>.<mtime>.prev` (+ its manifest),
    keeps the newest 3, then publishes the new file and writes its manifest.
- **Compatibility:** a slot with no manifest (built before this) is judged on its own lines
  only; its first rebuild writes the manifest. The left-out-rows case changed from "built,
  rows named" to "refused" (`ontology_recovery_file_native` SURF-1 leg edited deliberately).
- **Gates:** `test/unit/ontology_recovery_generations_native.test.ts` (refusal lines, generation
  rotation + pruning, degraded refused with the slot byte-identical, emptied TLD refused even
  with accept_shrink, accepted shrink keeps a generation, non-superuser refused).
- **Fixtures:** none.

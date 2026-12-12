# WC-2026-12-12-test-tld-database-names-tipo-derived — every test-TLD diffusion database is tipo-named

- **Date:** 2026-12-12. Fixture-contract change to the suite-owned `test` TLD; no node or
  TLD added, two existing nodes renamed. Extends WC-2026-11-30-test-tld-clone-database-names
  (RCX-056), which renamed the clones in INSTALL domains and left the hand-authored legacy
  nodes under test domains untouched.
- **Shape before:** `test63` (under element `test5`, domain `test43` — the client suite's
  pinned `SUITE_DIFFUSION_DOMAIN`) was named `web_cuny_dev`, and `test155` (domain
  `test153`) `web_dedalo_education`: database names copied from real installations.
  Rendering `tool_diffusion` in `bun run test:client` probed `web_cuny_dev` by name — on
  the developer's installation MariaDB, because the client suite's server was not yet
  armed at the suite's own (measured on lane `dedalo_mib_v7_test_rc`: `Access denied for
  user … to database 'web_cuny_dev'`).
- **Shape after:** `test63` → `test63_web`, `test155` → `test155_web` (term, `lg-spa`). Every
  `database` node of `src/core/test_data/test_tld_ontology.json` now carries the
  `<tipo>_…` form (`scripts/lib/test_tld_clone_naming.ts` `isClonedDatabaseName`), which no
  installation's database name can equal.
- **Gate:** `test/unit/test_tld_ontology_gate.test.ts` ("every test diffusion database
  carries a tipo-derived name, test domains included"). Mutant (`test63` back to
  `web_cuny_dev`) → red.
- **Fixtures:** the suite database must be rebuilt (`bun run test:db:setup`). No parity
  fixture and no client test names either database.

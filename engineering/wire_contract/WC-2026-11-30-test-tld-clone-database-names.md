# WC-2026-11-30-test-tld-clone-database-names — a cloned diffusion database gets a tipo-derived name

- **Date:** 2026-11-30 (RC deep audit RCX-056, workstream W7). This is a fixture-contract
  change to the suite-owned `test` TLD. No new node or TLD is added; four existing clone
  nodes are renamed.
- **Shape before:** `scripts/clone_into_test_tld.ts` copied a diffusion `database` node's
  name verbatim. A clone keeps its source's domain, because its element's parent is the
  install's domain node and is never cloned. So suite element `test6868` (the clone of
  `oh63`, under `dd348`) published into `web_default.interview`, the same database and
  table as shipped `oh63`: two sections in one `(section_id, lang)`-keyed table. The new
  compile refusal (WC-2026-11-30-source-table-one-owner) correctly refused `oh63` on the
  suite database (`diffusion_seed_compiles_native`).
- **Shape after:** every cloned `database` node's term (each language) and machine name is
  `<target tipo>_<source name>` (`scripts/lib/test_tld_clone_naming.ts`, read by the clone
  script's `cloneTerm`). In `src/core/test_data/test_tld_ontology.json` the nodes are:
  - `test3412` → `test3412_web_mdcat`
  - `test6345` → `test6345_web_sardinia`
  - `test6466` → `test6466_web_numisdata_default`
  - `test6884` → `test6884_web_default`

  The domains are unchanged. Hand-authored legacy nodes (`test63`, `test155`) are not
  clones and sit under test domains, so they are untouched.
- **Regeneration:** the clone script currently cannot regenerate the file, because it
  refuses with `manifest root(s) absent from every local ontology source: mht2`. That was
  already the case before this change. The four nodes were therefore renamed by applying
  `clonedDatabaseTerm` to the clone (tipo-map target) database nodes of the committed
  JSON, and every other byte is unchanged. The next regeneration produces the same names
  through `cloneTerm`.
- **Gates:**
  - `test/unit/test_tld_ontology_gate.test.ts` ("a test diffusion database in an INSTALL
    domain never takes an install name"): every `database` node whose domain is not a
    test node carries the tipo-derived name. The anti-vacuity floor is `test6884`. The
    mutant (pre-change JSON restored) was red.
  - `test/unit/diffusion_seed_compiles_native.test.ts`: shipped `oh63` compiles on the
    rebuilt suite database with no exemption.
- **Fixtures:** the suite database must be rebuilt (`bun run test:db:setup`). No parity
  fixture names these databases.

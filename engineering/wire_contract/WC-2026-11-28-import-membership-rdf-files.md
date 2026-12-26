# WC-2026-11-28-import-membership-rdf-files — the RDF and media-file importers write only members of the record's section

- **Date:** 2026-11-28 (RCD-50 siblings, rc delta audit 2026-11-27).
- **Decision:** none new — the membership law of WC-2026-11-28-import-section-membership
  (`importSectionStoredTipos` / `assertSectionMembers`, `src/core/tools/import_section_members.ts`)
  applied to the two import doors it missed.
- **Shape before (TS):** `tool_import_rdf` (`executeRdfImport`, `runRdfImport`) wrote every op's
  component into its record as the external ontology mapped it; `tool_import_files` wrote the
  client `tool_config.ddo_map` roles, the media component and the portal component wherever the
  request named them. Only the write door asked, and a global admin holds level 3 on every tipo, so
  a component of ANOTHER section landed as an invisible key in the record's JSONB.
- **Shape after (TS):**
  - **RDF** (`tools/tool_import_rdf/server/rdf_import_membership.ts`, `pruneWritable` = the
    target check then the membership check, at the three pre-write points: the run's plan, each
    fetched term's plan, the executor's IRI): an op whose component (a term's: its identifier
    component) is not a member of its record's section — the caller's for a `caller` target, the
    op's `section_tipo` otherwise — is SKIPPED before anything is looked up, fetched, created or
    written. Report line: `{component_tipo, code: 'request.invalid_data', reason: "'<tipo>' is not a
    component of section '<s>' — ontology <node> maps it; fix the ontology node"}`. A foreign term or
    intermediate is never created; ops on it, and a term only a foreign link reaches, are skipped
    `depends on <key>, which failed` with the same code (the off-target pruning tail, now shared:
    `pruneByVerdicts`). The rest of the plan commits; a plan whose only ops are foreign mints no
    dd800.
  - **import_files** (`tools/tool_import_files/server/import_files_members.ts`): STATIC — before
    the first file, every pair the request names (role writes `target_filename` / `target_date` /
    `input_component` in their section, `'self'` = caller, and `component_option` in `section`
    mode only — the one mode that writes it; the portals a SELECTED file processor names on the
    caller — crop_50's `custom_arguments` — and the media target in each one's target section;
    the media target in the caller section without a ddo_map or in `section_resource`, in the
    `target_component`'s section in the match modes, in each caller portal's target section in
    `section` mode) — a
    foreign one throws `request.invalid_data` for the WHOLE request, publicMessage `Import refused:
    '<tipo>' is not a component of section '<s>'[; …] — nothing was written`; no record is created.
    AT THE WRITE — `setComponentsData` per role write, the per-(record, component) write-door
    memo (media ingest, portal writes, a file processor's portal) and `assertPortalTargetWritable`
    (the media component in the portal's target section, before its child is born) refuse the same
    way; inside the file loop that is a per-file `errors[]` line. One walk per pair per run: a
    proven pair joins the run's `MemberMemo` (seeded by the static half); a refused one never does.
- **Reason:** a foreign key is data of nothing: invisible, unexported, unrevertable by hand.
- **Gate reconciliation:** `test/unit/import_rdf_files_membership_native.test.ts` (R1–R7,
  F1–F14; red before — R7, the run-level and fetched-term prunes of `runRdfImport` through an
  in-memory external ontology, is red under either prune reverted to the target check alone). `rdf_import_execute_native` scratch portals `zzrdfcap1-3` moved from orphans to
  box-parked under `test34` (members, outside test3's edit form). No parity fixture reads these
  doors; no fixture change, no re-harvest.
- **Addendum 2026-12-24 (WC-2026-12-20-import-refusals-public):** the `import_files` refusal of a
  whole request is thrown as `request.invalid`, not `request.invalid_data`. The RDF report line keeps
  `request.invalid_data`.

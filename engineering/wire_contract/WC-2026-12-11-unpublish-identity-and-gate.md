# WC-2026-12-11-unpublish-identity-and-gate — the unpublish doors judge a record by the publish side's identity and gate

- **Date:** 2026-12-11 (RC delta re-audit `audits/2026-11-29_rc_deep/delta_reaudit/`
  RCY-089, RCY-090, RCY-092, RCY-093, RCY-095, RCY-099, RCY-246, RCY-251).
- **Decision:** delta REMEDIATION C6 (D7: an unpublish fails closed). DEC-12 gate:
  `test/unit/diffusion_unpublish_identity_native.test.ts` (each leg red against
  its mutant).
- **Shape before (TS):**
  - `DiffusionSqlTarget.element_tipo` named the REAL element for an element alias;
    the delete door and the reconcile read the real node's `service_name`;
  - the settle, the reconcile scan and its apply judged a record by its
    publication flag alone (the plan's table-level `is_publishable` ignored);
  - a dd1758 intent row carried no record generation; a publish superseded only
    its own element's runner debt; a confirmed runner withdrawal wrote no row;
  - unlinking a record's per-record file left the directory's
    `diffusion_{rdf,xml}_merged.*` / `diffusion_{rdf,xml,md}.zip`;
  - the reconcile apply removed what the scan had listed without re-reading it.
- **Shape after (TS):**
  - `element_tipo` is the PUBLISHING element (the alias); new optional
    `element_real_tipo` names the real node it re-parents. Element-restricted
    doors match either;
  - service directory + owl:Class come from `resolveElementIdentity` (alias own
    properties win, else the real node's);
  - `recordPublicationVerdicts(section, ids, override?)`: `true` → an existing
    record is publishable, `false` → unpublishable, undefined → the flag;
    absence is never overridden. Override = the element's compiled
    `SectionPlan.publishable` (`src/diffusion/api/publication_override.ts`); the
    reconcile combines the elements writing one store target (any true wins);
  - intent rows carry `misc.dd1758_epoch` (the record generation at delete); a
    live record of ANOTHER generation leaves the debt owed;
  - a publish supersedes the runner debt of every element sharing a target
    `db|table` with the publishing element;
  - `removeOrLedgerDebt` writes an `unpublished` (decided_by runner) row for each
    confirmed id whose latest row for that element is not already `unpublished`
    — `readPublicationHistory().state` reads 'unpublished';
  - the delete door (and the reconcile apply for a file ghost) withdraws the
    directory's consolidated artifacts BEFORE the record file, only when the
    record had a file; the next run re-renders them;
  - the reconcile apply re-reads each ghost's verdict under the target fence
    and removes only what is still a ghost; an unreadable re-check removes
    nothing and is reported in `failed`.
- **Reason:** a door that judges by another identity or another gate than the
  publish side either reports a withdrawal that did not happen or removes a
  record that belongs online.
- **Gate reconciliation:** no parity gate covers these doors (TS-native ledger);
  `diffusion_graph_native` pins the alias target shape;
  `diffusion_delete_chunked_native` plants its re-check verdict (its ghosts
  are synthetic over live playground ids).
- **Fixture interaction (DEC-14b):** none — no re-harvest.

## Addendum 2026-12-11 — review-diff (C6)

- **RCY-099, the reborn record's publish.** The generation check alone made the
  retry DELETE a reborn record's fresh copy: the public row is keyed by address,
  and nothing superseded a dead generation's delete-door row
  (`supersedeOwedUnpublishesOnPublish` touched runner rows only). A publish now
  also supersedes, in the same transaction, each pending door row of the
  published ids whose `dd1758_epoch` is numeric and OLDER than the address's
  current generation. A row carrying the current epoch (the door committing
  beside the unit) or no epoch stays owed. Gate: `diffusion_unpublish_identity_native`
  'RCY-099 review' (mutants: clause dropped, `<=` → both red).
- **Scan half gated.** `scanPublicTier` judging a marker under the table override
  (RCY-093) and a file under the alias's own service (RCY-095) is now pinned by
  outcome (same file; mutants: override dropped at the marker site, service read
  from the real node → red).
- **Seam.** The settle's lazy facade import (`sectionPublishableOverride`) is a
  listed core→diffusion seam in `diffusion_boundaries`, whose dynamic-import
  scan now runs on full file text (a formatter-split `import(\n'…')` evaded the
  per-line scan; planted control + stale-seam check).

## Addendum 2026-12-17 — Phase C re-audit (Z6: RCZ-046, RCZ-194, RCZ-299)

CLASS (RCY-090 / RCY-244 for file targets): the RCY-090 consolidated withdrawal held at the delete
door and the reconcile file-ghost apply only; a publication RUN's own withdrawal (the rdf / xml /
markdown writers' `removeRecords`) left the merged document + zip holding the record until a close
that a cancel or a failed later batch never reaches, while RCY-246 ledgered it 'unpublished'; and
an unlink failure THREW out of `removeRecords` (no pending debt for the file left public, no
'unpublished' row for the ones removed).

- **One rule, three doors.** `published_files.ts` `withdrawRecordFiles(dir, type, files)` (the
  consolidated set FIRST, then the record's files; ENOENT is success) + `recordFilesToWithdraw`
  (canonical file + rdf legacy variants) serve the delete door (`unlinkRecordFiles`), the reconcile
  file-ghost apply (`unpublishTargetGhosts`) and the writers (`files.ts` `removePerRecordFiles`).
- **Per-record `unconfirmed`.** `removePerRecordFiles` catches per record and answers
  `unconfirmed` {sectionIds, reason: 'record file not withdrawn (cause in the server log)'}; the
  runner ledgers those pending and the rest 'unpublished' (`removeOrLedgerDebt`, unchanged).
- **One name source (RCZ-299).** The consolidated names (`RDF_MERGED_NAME`, `RDF_ZIP_NAME`,
  `XML_MERGED_NAME`, `XML_ZIP_NAME`, `MD_ZIP_NAME`) are defined once in `published_files.ts`; the
  writers import them and `CONSOLIDATED_ARTIFACT_NAMES` is built from them.

Wire: a run that removes a published per-record file now withdraws that directory's merged
document and zip at once (the close re-renders them, as before). Gates:
`diffusion_consolidated_withdrawn_native` "a run's own removal…" (rdf/xml/markdown; mutant: the
consolidated loop dropped → 3 red), "a file removal that cannot unlink…" (mutant: rethrow → 3 red);
its census cases now read the door's map, so a writer/map drift reds there.

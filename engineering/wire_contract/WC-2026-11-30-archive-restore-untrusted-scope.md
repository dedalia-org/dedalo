# WC-2026-11-30-archive-restore-untrusted-scope — a restore writes only its records' own media and the sections it was told to

- **Date:** 2026-11-30 (RC deep audit, RCX-185).
- **Decision:** DEC-12 (gated: `test/unit/raw_roundtrip_native.test.ts` RCX-185 crafted-entry cases —
  marker store, auth marker, root-level rule file, foreign owner, underived path: each refused
  `archive.refused`, no planted file, no new Time Machine row, rows unchanged; mutants: both media
  checks removed → 5 red, the derivation removed → the underived case red.
  `test/unit/archive_restore_username_rule_native.test.ts` U0: a dd128 archive restored without
  naming the section is refused, nothing written; mutant: the check removed → red).
- **Shape before (TS):** `restore.ts planMedia` copied every `manifest.media.files[].path` that
  resolved under the media root — including `<media>/.publication/{auth,pub,dbs}` (the
  web-server access-control store) and the generated rule files — with nothing tying the path to
  the record named in `section_tipo/section_id`; and `restoreArchive` wrote every section the
  manifest named, `dd128` users and `dd234` profiles included (a new loginable account with its
  own hash and profile was written as-is). The format doc calls the manifest untrusted input.
- **Shape after (TS):**
  - **Plan time (nothing written):** a security section (`SECURITY_SECTIONS` = `dd128`, `dd234`)
    not named in `RestoreOptions.securitySections` (CLI `--security-sections dd128,dd234`) is
    refused. A media path at the media root or through a dot segment, or naming an owner that is
    not an archived record, is refused.
  - **After the ontology commit, before any row or file:** every media path must be one
    `media/file_ops.ts deriveSectionMediaPaths` derives for its owner from the archived record's own
    media column (every quality × extension + posterframe, resolved against the destination
    ontology). Otherwise refused; the message says the ontology subtree (inert without records,
    re-runnable) was committed and no record / media file was written.
- **CLI / options:** new `--security-sections <tipo,…>` / `securitySections`. A restore of a
  users or profiles archive that worked before now needs it. No override exists for the media
  ownership refusals.
- **Response shape:** unchanged (`RestoreOutcome`); new `archive.refused` causes only.
- **Canon:** `engineering/ARCHIVE_FORMAT.md` → Restore semantics 6–7; `docs/using/exporting_data.md`.

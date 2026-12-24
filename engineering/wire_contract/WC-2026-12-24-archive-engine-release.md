# WC-2026-12-24-archive-engine-release — an archive's manifest names the release that wrote it

- **Date:** 2026-12-24 (RC deep audit, RDA-1139; owner ruling 2026-12-24).
- **Decision:** DEC-12 (gated: `test/unit/raw_roundtrip_native.test.ts`,
  `test/unit/release_identity_separation_tripwire.test.ts`).
- Code: `src/core/archive/extract.ts`, `src/core/archive/manifest.ts` (`statedRelease`),
  `scripts/archive.ts verify`. Format: `engineering/ARCHIVE_FORMAT.md`.

## Shape before

`manifest.json` named its writer only by `engine_version`, the data version (`7.0.0`): the same value for
every prerelease over one data version.

## Shape after

Plus `engine_release`, OPTIONAL: the release identity (`7.0.0-beta.10`). `engine_version` and
`format_version` (`1`) are unchanged. A manifest without the key reads; a value that is not a release name
is read as absent; no check depends on it; an older reader ignores it.

## Reason

To find the archives a faulty release wrote, the release has to be in them.

## Gate reconciliation

No fixture change (TS-only artifact).

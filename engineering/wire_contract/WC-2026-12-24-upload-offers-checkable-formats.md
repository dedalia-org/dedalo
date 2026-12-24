# WC-2026-12-24-upload-offers-checkable-formats — the upload offer holds only formats the content check admits

- **Date:** 2026-12-24 (RC deep audit, Phase C2, RDA-1401: owner ruling "keep, no upload").
- **Decision:** `DEDALO_IMAGE_EXTENSIONS_SUPPORTED` keeps `raw`, because `resolveMaster` walks that list to find the
  originals old installations hold. The upload no longer offers it.
- **Code:** `src/core/media/engine/mime.ts` (`KIND_EXTENSIONS`, `isAdmissibleExtension`),
  `src/core/section/media_features.ts`.

| Response | Before | After |
|---|---|---|
| `context.features.allowed_extensions` of a media component | the configured list | the configured list without the extensions no content check admits (`raw`, and any other an installation adds) |
| upload of such a file, `media.upload_rejected` | `Unrecognized file signature (declared '.raw')` | `Dédalo does not accept '.raw' files. It accepts: jpg, jpeg, …` |

## Gates

`test/unit/media_upload.test.ts`, `test/unit/media_engine.test.ts`,
`test/parity/component_image_context_differential.test.ts` (the frozen list minus `raw`).

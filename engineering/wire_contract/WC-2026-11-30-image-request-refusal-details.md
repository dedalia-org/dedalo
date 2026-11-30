# WC-2026-11-30-image-request-refusal-details — an image-request refusal carries its id in `details.refusal`

- **Date:** 2026-11-30 (W9 review S2-4 of fc646cc2af^..b6f2941deb).
- **Shape before:** `update_code.request_image_update` / `cancel_image_update_request` refused
  `maintenance.action_refused` (400) and the id was put in `coordinates.reason` (+ `walk`,
  `data_version`). Coordinates NEVER serialize (convert.ts; ERRORS_SPEC disclosure ladder), so the
  wire carried only the English public sentence: the panel's `update_code_image_refused_<id>`
  labels (18 catalogs) were unreachable in every language, and the two entries
  WC-2026-10-09-update-code-image-channel / WC-2026-11-30-image-request-data-version described a
  wire field that did not exist.
- **Shape after:** a dedicated public code `update.image_request_refused` (409 conflict, label
  `error_update_image_request_refused` "The image update request was refused (${refusal})"),
  `details_keys: ['refusal']` — `error.details.refusal` ∈ the closed set of update_code.ts
  IMAGE_REQUEST_REFUSALS (`not_image_channel`, `host_updater_not_alive`, `request_pending`,
  `malformed_version`, `version_refused`, `data_version_not_current`, `request_claimed`,
  `no_request`). `walk` and `data_version` are log-only coordinates (the public sentence names the
  data-version state where it matters). The client (`render_update_code.js image_refusal_text`)
  reads `error.details.refusal`.
- **Supersedes:** the `coordinates.reason` / `coordinates.walk` / `coordinates.data_version` wire
  claims of WC-2026-10-09-update-code-image-channel and WC-2026-11-30-image-request-data-version.
- **Gates:** `image_update_request_native` (the SERIALIZED body — toErrorBody — carries
  `code: update.image_request_refused`, `details: {refusal}`, no `coordinates`);
  `error_registry_native` (label placeholder ≡ details_keys).
- **Fixtures:** none.
- **Addendum 2026-11-30 (W9 review3 S2-3, #4, #5, #13):**
  - the closed set changes: `data_version_not_current` is replaced by one id per verdict —
    `data_version_pending`, `data_version_ahead`, `data_version_unreachable`,
    `data_version_unknown` — and a nightly (`-dev`) target refuses `nightly_image` (was
    `version_refused`). Each id's label gives ITS remedy: label-first wording with a shared id
    told a nightly to "install the releases in order" and an ahead database to "run Update
    data". The `data_version` coordinate is gone (the id carries it); `walk` stays log-only.
    Twelve ids: update_code.ts `IMAGE_REQUEST_REFUSALS` (exported, with `imageRequestRefusal`).
  - Labels: `update_code_image_refused_data_version_not_current` renamed
    `…_data_version_pending` (text kept); `…_nightly_image`, `…_data_version_ahead`,
    `…_data_version_unreachable`, `…_data_version_unknown` added, all 18 catalogs.
  - Gates: `client_update_code_render` "image request refusal" (the client's
    `image_refusal_text`, extracted and run on `toErrorBody` of every closed id and of the real
    widget door's refusal, yields that id's label; a label for every id, read from the imported
    table), `image_update_request_native` (nightly → `nightly_image`, each data-version verdict
    → its id).
- **Addendum 2026-11-30 (W9 review4 #4/#6):** the closed id set is now TYPED — `IMAGE_REQUEST_REFUSALS`
  is `Record<ImageRequestRefusal | CancelRefusal, string>` and `imageRequestRefusal(reason)` takes that
  union, so a producer id without a row (and so without a label row the render gate walks) fails `tsc`.
  The data-version ids are DERIVED: `DataVersionRefusal = data_version_${Exclude<DataVersionStateName,'ok'>}`,
  mapped exhaustively; a door rule outside that set is no longer narrowed into `data_version_unknown`
  (another verdict's remedy) — it throws `internal.invariant` (coordinates: module, rule). Gate:
  image_update_request_native walks every refused verdict (pending/ahead/unreachable/unknown) and pins
  the walk equal to `DATA_VERSION_REFUSAL_IDS`.

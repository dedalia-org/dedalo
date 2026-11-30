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

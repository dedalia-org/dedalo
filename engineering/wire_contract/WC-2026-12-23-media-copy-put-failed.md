# WC-2026-12-23-media-copy-put-failed — one file that cannot be copied no longer stops a media-copy round

- **Date:** 2026-12-23 (RC deep audit, Phase C2: RDA-404, 406, 554, 781, 816).
- **Code:** `src/diffusion/targets/mediastore/{media_copy,media_copy_apply,put_failures,local_file_error}.ts`,
  `src/core/publication_host/media_copy_status.ts`.

| Case | Before | After |
|---|---|---|
| one file unreadable here, or refused by the agent for its path | the plan or the round failed; no file after it was ever sent | named in the log and passed over; the round settles `failed` with `last_error: put_failed` (new value) |
| many files refused by the agent | the round ended with the last refusal's own code, and every later round stopped at the same files | the round settles `put_failed`; the next one tries the files it did not reach first (RDA-781) |
| a file behind a broken link whose record was withdrawn | kept on the host | withdrawn like any other |
| a marker withdrawn while the host's mode could not be read, no file there | `blocked` for good | owes nothing |

A failure of the HOST still stops the puts at once. Gates: `media_copy_native`, `media_copy_apply_native`,
`publication_host_media_copy_status`.

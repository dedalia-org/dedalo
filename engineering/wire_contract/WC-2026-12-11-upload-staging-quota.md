# WC-2026-12-11-upload-staging-quota — the upload door refuses a part past the user's staging quota; abandoned transfers are swept install-wide

- **Date:** 2026-12-11 (Phase C, workstream C5: RCY-115 / RCX-091).
- **Shape before:** the multipart upload door (and the MCP `upload_media` and rich-text
  image doors, which stage through the same receiver) bounded ONE transfer
  (`DEDALO_UPLOAD_MAX_SIZE_BYTES`, MEDIA-03) and nothing else: a user could stage
  without limit across key_dirs, upload ids and names. Abandoned transfers were swept
  only on a listing or a join of the SAME (user, key_dir).
- **Shape after:** before a part or a single-shot body is written, the receiver sums
  every byte the user holds under their staging subtree; when that plus the part would
  exceed `DEDALO_UPLOAD_STAGING_QUOTA_BYTES` (default 20 GiB, `0` off, never below the
  per-file ceiling) it refuses `media.upload_rejected` (400, `coordinates.quota_bytes`;
  public message "your upload area is full … import or remove staged files, or cancel
  unfinished uploads"). Nothing of the part is written. Every upload request and every
  staged-file listing also runs the install-wide sweep (every user, every key_dir) at
  most hourly — throttled by `<staging base>/.last_sweep`'s mtime, shared by instances
  on one media tree. Abandoned transfers older than 24 h are collected; completed staged
  files never are. Success payloads unchanged.
- **Not added:** a grant check on the upload door. Every account may write its own user
  image (dd522, self-service), so "may write some media component" admits every session;
  the request names no target record — the ingest door judges the target
  (`authorizeRecordAccess`). Reason recorded in `media/ingest/staging_quota.ts`.
- **Reason:** any session holder could fill the media volume.
- **Gate reconciliation:** no parity fixture records an upload; no re-harvest. Gate:
  `media_staging_quota_native` (quota arithmetic, door refusal before write + other user
  unaffected, install-wide sweep + throttle, cross-user collection by a listing).

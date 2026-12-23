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

## Addendum 2026-12-17 — the quota is judged on a ledger; two count ceilings; the sweep leaves the request path (RCZ-031)

- **Shape before:** every receipt walked the user's whole staging subtree synchronously
  (bytes bounded, entries not), and the install-wide sweep ran inside whichever upload or
  listing triggered it: 50 000 empty transfers made every later request of that account
  — and every request of the process meanwhile — stall for seconds.
- **Shape after:**
  - **Owner ruling 2026-12-17.** The receipt judges a per-user running ledger
    (bytes, entries, in-flight transfers) in O(1). It is reconciled from disk
    asynchronously (yielding) on the user's first receipt after a restart, in the
    background past one minute, and before ANY refusal. That last rule means an
    over-count left by an unreported decrease (join, cancel, delete, ingest, sweep)
    never refuses. There is no synchronous read.
  - **Two new per-user ceilings**, catalog keys, both `0` = off, refused
    `media.upload_rejected` (400) before a byte is written:
    - `DEDALO_UPLOAD_STAGING_MAX_TRANSFERS` (default 64) caps unfinished `.up_<id>`
      transfers. Public message: "you have N unfinished uploads (at most M) — let them
      finish, or cancel the ones you do not need, and try again".
    - `DEDALO_UPLOAD_STAGING_MAX_ENTRIES` (default 10 000) caps completed staged files
      plus received parts; companions are not counted. Public message: "your upload
      area holds too many files (N, at most M) — …".
  - **A zero-length chunk** is refused, public message "upload: an empty chunk was
    sent". A zero-length single-shot body was already refused by the sniffer.
  - **The install-wide sweep** no longer runs on any request. A background timer runs
    it hourly, from five minutes after a serving boot, and yields between key_dirs.
    The `.last_sweep` stamp still throttles instances on one tree. A staged-file
    listing still sweeps the caller's own key_dir.
  - **The in-process receiver** `receiveUpload` (HTTP, rich-text image, MCP
    `upload_media`, the acquisition tools) is now `async`.
  - The byte-quota refusal sentence and its `coordinates.quota_bytes` are unchanged.
    Success payloads are unchanged.
- **Reason:** bound weight, not count (D2/E2); a per-request walk of attacker-sized
  directories on Bun's single event loop is a process-wide stall.
- **Gate reconciliation:** no parity fixture records an upload. Gate:
  `media_staging_ledger_native`, 10 legs, every one an outcome:
  - a receipt touches none of 3 000 other entries;
  - the reconcile yields;
  - the 65th transfer is refused;
  - the 10 001st entry is refused;
  - a zero-length chunk is refused;
  - an unreported decrease never refuses;
  - a restart judges from disk;
  - a sweep frees the user at once;
  - an unread ledger refuses loudly.

  Mutants red: always walk, synchronous walk, each ceiling's branch, the empty-chunk
  check, the re-read before refusal, and the unread guard.
  `media_staging_quota_native`'s cross-user listing leg is inverted: a listing no
  longer walks the install.


  The background sweeper that replaced the request-path walk is gated too
  (`media_staging_ledger_native` 8–11, review of cb48ee3354): a tick collects another
  user's abandoned transfer; start is idempotent and stop clears both timers; the serving
  process calls `startStagingSweeper()` once, inside the serving-boot guard; the upload
  ROUTE (`handleMediaUpload`) runs no install-wide sweep. Mutants red: the boot call
  removed, a no-op tick, a non-idempotent start, a sweep re-added to the route, a stop that
  leaves the first-tick timer.

## Addendum 2026-12-17 — a refusal is never judged on a double count (review of cb48ee3354)

  A reconcile walk that overlapped
  growth admitted during it may count that growth twice (on disk AND added); such totals are an
  upper bound, so a refusal judged on them walks once more first (bounded: one retry). Gate leg
  6d in `media_staging_ledger_native` (retry removed / overlap flag dropped each red).

## Addendum 2026-12-17 — empty key_dirs cannot pile up (review of cb48ee3354)

  A key_dir is created only once a receipt
  passed its checks (`upload.ts` ensureKeyDir — after the sniff / the chunk-index check), and
  the background sweep removes a key_dir left empty past the orphan TTL. An empty directory is
  no staged entry, so without both it escaped every ceiling. Gate legs 12/13 in
  `media_staging_ledger_native` (early mkdir / no sweep rmdir / no TTL each red).

## Addendum 2026-12-17 — refused single-shot key_dir, overlap per intake, sweeper legs by outcome (review of 7e6dab29ab)

  A single-shot receipt the STRUCTURAL verify refuses (after
  the sniff passed) removes the key_dir it created itself (never a pre-existing one); the
  overlap flag is set per admitted intake that adds anything (an entry, a transfer, bytes),
  never read off the signed growth sum (a +N and a −N resend cancel there while the walk may
  have seen only the +N). Leg 6d″ (bytes only). Gates: legs 12 / 6d′; the sweeper legs now measure the cleared HANDLES, the boot
  call as an unconditional statement in code (comments stripped), and the route by outcome
  (another user's abandoned transfer survives) with a positive control on the spy.

## Addendum 2026-12-22 — a finished transfer is not an unfinished one; a join is never refused for space (G2-R1-media-ingest-1, G2-R1-media-ingest-3)

- **Shape before:** a transfer directory kept only for its outcome record (the replay of a
  resent join) counted as an unfinished upload for 24 h, so the 65th chunked file of a
  batch was refused with "you have 64 unfinished uploads". And the output of a join was
  judged like a new receipt (SEC7-137), so a file whose accepted parts filled more than
  half of the quota could never be joined.
- **Shape after:**
  - `DEDALO_UPLOAD_STAGING_MAX_TRANSFERS` counts a transfer until it is joined. A part
    posted into a finished transfer opens it again and is judged as a new one. Finished
    records are bounded apart: the newest `DEDALO_UPLOAD_STAGING_MAX_TRANSFERS` are kept,
    and older ones go once five minutes old; a join resent after that answers as an unknown
    transfer does.
  - A join is never answered with the quota refusal. A user's joins share the quota; past
    it exactly one runs, and the others are answered the existing retryable
    `media.upload_assembling` with `details.assembled_bytes` = the running outputs' size,
    the progress signal the client's join loop already follows. No new code or field.
- **Reason:** both refusals blocked valid uploads. SEC7-137 stands: a user's staging holds
  at most the quota plus one file.
- **Gate reconciliation:** `media_staging_ledger_native` legs 14–20. Mutants red: finished
  dirs counted, a reopened transfer uncounted, no bound on the records, no age guard, no
  sole-join rule, no waiting, a turn never released.

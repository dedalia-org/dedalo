# WC-2026-10-09-update-code-image-channel — `update_code` on a container installation: `consumer.image`, and two widget actions that record an update for the Docker host

- **Date:** 2026-10-09 (installer unification, items D3 + the engine side of D4).
- **Decision:** installer unification plan D3 (the code-update panel is
  image-channel aware instead of a dead-end refusal) and D4 (an opt-in HOST
  updater acts only on a request the panel recorded; the engine is never given
  docker access). TS-native: no PHP shape exists for any of it.

## Shape before (TS)

- **`update_code` `get_widget_value` → `consumer`:** `{ engine, checks, ready,
  last_update, restore_points, tree }` on every installation. On a container
  installation the only statement was the `channel` check
  (`{id:'channel', state:'blocked', detail:'image'}`) and `ready:false` — the
  panel headlined "Update blocked" with nothing to act on.
- **`update_code.apiActions`:** `update_code`, `restore_code`,
  `delete_restore_point`.

## Shape after (TS)

- **`consumer.image`** — present ONLY when `detectDeploymentChannel(projectRoot)
  === 'image'` (the `channel` check's own predicate); ABSENT otherwise, so the
  tree-swap wire is byte-unchanged. `checks` and `ready` are unchanged on both
  channels (the in-container swap really is refused). Built by
  `src/core/update/image_channel.ts`, never throws (each part degrades to null):

  ```
  image: {
    source: {
      mode: 'pull' | 'build' | null,          // DEDALO_CONTAINER_IMAGE_MODE (validated)
      repository: string | null,              // DEDALO_CONTAINER_IMAGE (validated, no tag)
      official: { id, label, role: 'primary'|'mirror' } | null   // engineering/image_registries.json
    },
    update_command: { program: 'deploy/dedalo-image-update.sh', version_flag: '--version' },
    host_updater: {
      state: 'absent' | 'stale' | 'alive',    // alive ⇔ now − seen_at ≤ max(3 × interval_seconds, 180 s)
      seen_at: ISO | null, interval_seconds: number | null,
      mode: 'pull'|'build'|null, image: string|null, pinned: string|null,
      verify: 'cosign'|'none'|null, running_digest: 'sha256:<64hex>'|null
    },
    request: {
      id: uuid-v4, tag: 'X.Y.Z' | 'X.Y.Z-dev', version: 'X.Y.Z', channel: 'master'|'dev',
      from_version: string, requested_at: ISO, requested_by: number,
      state: 'requested' | 'claimed', claimed_at: ISO | null
    } | null,
    last_outcome: {
      schema: 1, request_id: uuid|null, from: string, to: string, mode: 'pull'|'build'|null,
      image: string, status: 'green'|'rolled_back'|'rollback_failed'|'refused'|'failed',
      detail: 'healthy'|'health_timeout'|'unhealthy'|'pull_failed'|'verify_failed'|'build_failed'|
              'backup_failed'|'version_refused'|'downgrade_refused'|'same_version'|'not_running'|'env_incomplete'|
              'locked'|'interrupted'|'malformed_request'|'service_major_mismatch'|'service_pin_failed'|
              'site_render_failed'|'cert_migration_failed',
      backup: string|null, digest: 'sha256:<64hex>'|null,
      started_at: ISO|null, finished_at: ISO|null, recorded_at: ISO
    } | null
  }
  ```

  Facts and machine ids only; the client composes the host command from
  `update_command` + the manifest item (`<program> --version <version>[-dev]`,
  only for a strict `X.Y.Z` version) and words everything from labels.
- **Two new `update_code` actions** (`widget_request`, ownership-gated like their
  neighbours — `update_ownership_tripwire`):
  - `request_image_update` — options `{ version: 'X.Y.Z', channel?: 'master'|'dev' }`.
    Gates in order: superuser (`perm.superuser_required`) and maintenance mode
    (`maintenance.mode_required`) — the code update's own preconditions; then
    refusals `maintenance.action_refused` with `coordinates.reason` ∈
    `not_image_channel | host_updater_not_alive | request_pending |
    malformed_version | dev_channel_not_enabled | version_refused`
    (`dev_channel_not_enabled`: a `channel: 'dev'` target while the host updater's
    heartbeat pins a RELEASE tag — a request never moves a release installation onto
    developer images; the host updater refuses the same request as `version_refused`;
    the last with `coordinates.walk` ∈
    `downgrade_or_same_version | version_skip`, the id of THE walk rule,
    `src/core/update/version_walk.ts`). Success writes
    `<private>/image_update/request.json` exclusively and answers
    `{ data: { request: <the request object above> } }`.
  - `cancel_image_update_request` — options `{}`. Superuser only (no
    maintenance-mode demand). Refusals `coordinates.reason` ∈
    `request_claimed | no_request`. Success answers `{ data: { cancelled: true } }`.
- **The host side** reads the same files through
  `scripts/ops/image_update_channel.ts` (`check-target`, `heartbeat`, `claim`,
  `orphan`, `outcome`, `status`) — a CLI contract, not a wire one, gated by
  `test/unit/image_update_channel_native.test.ts`.

## Reason

A container installation's code IS its image; only the Docker host can replace
it, and the engine must never hold docker.sock. The panel therefore has to say
where the image comes from and give the operator the exact host command — or,
when the operator installed the host updater, record a request the host claims.
Before this the panel's whole answer was a refusal.

## Gate reconciliation

- TS-native, no parity gate involved: `update_status_native` (the block appears
  iff the channel is image; host-updater thresholds; request/inflight/outcome;
  malformed files never throw), `update_code_widget_native` (every refusal id in
  gate order, one write, the walk verdict equals `assertLinearUpgrade`, cancel),
  `image_update_channel_native` (every CLI verb executed, file modes),
  `client_update_code_render` + the browser suite `test_update_code.js` "image
  channel" (the block, the command, the request button only when alive),
  `update_ownership_tripwire` (EXPECTED_GATED) and
  `maintenance_door_unbounded_native` (REQUEST_BOUNDED) enumerate both actions.
- **Fixture interaction (DEC-14b):** NO re-harvest; the frozen PHP fixtures never
  contained `consumer` (a TS-native panel) nor these actions.

## Addendum 2026-10-30 (update audit 2026-10-29: U-35, U-43, U-20)

- `last_outcome.detail` gains `same_version` (already in the shape above): a request for the
  version the stack is pinned at is refused with it, not `downgrade_refused`.
- **Claim is rename-first** (`image_update_channel.ts claimRequest`): the updater renames the
  request file to its claimed name BEFORE it reads or rewrites it, so a cancel racing a claim either
  removes the request (no claim) or finds nothing (the claim won). `request.state` keeps its values.
- **Interrupted update** (`deploy/dedalo-image-update.sh`): before the re-pin the script writes
  `.dedalo-image-update.pin` (`from`, `to`, the rollback tag, request id, checkout to restore) and
  traps TERM/INT/HUP → one rollback with `status: rolled_back|rollback_failed`, `detail:
  interrupted`. A marker left by a KILL refuses every run (`refused`/`interrupted`) until
  `--recover` reconciles it (rollback when the pin still names the marker's source or target;
  refused, marker kept, when it was changed by hand). The host updater runs `--recover` first on
  each pass (`reconcile_pin`). Gates: `image_update_script_native`, `image_update_claim_native`.

## Addendum 2026-11-13 (owner rulings C24 / C25, T1-17 D2 / D3)

- **The updater reconciles the stack file's third-party service pins**
  (`deploy/dedalo-image-update.sh` steps 4b / 7b): every service whose `image:` is
  pinned `name:tag@sha256:…` (never the product image) and whose RUNNING container
  carries another image is pulled and recreated ALONE (`up -d --no-build --no-deps
  <svc>`) after the database dump and before the engine's re-pin; a service that is
  not running (an opt-in profile) is left alone. `--check` lists what a run would
  reconcile.
- `last_outcome.detail` gains two values (closed enum
  `src/core/update/image_update_channel.ts OUTCOME_DETAILS`):
  `service_major_mismatch` — `status: refused`, nothing changed: a DATA-FORMAT
  service (postgres, mariadb, pgvector — `DATA_FORMAT_IMAGES`, C24) is pinned at
  another MAJOR than the running one, or the running tag spells no major (fail
  closed); a major moves by the documented migration, never by an image update.
  `service_pin_failed` — `status: failed`: a queued pin could not be pulled or its
  service recreated; nothing re-pinned, the engine untouched (a service already
  recreated keeps the checkout's pin — the rollback moves the engine only).
- The bash major grammar (`service_major_of`) is held equal to the installer's
  `dataFormatMajorOf` by `image_update_script_native`. Gates:
  `image_update_script_native` (C25 block), `operator_image_pin_tripwire` (4).

## Addendum 2026-11-28 — build mode judges the RELEASE's stack file (RCD-12)

Build mode checks the release out in the stack directory, which REPLACES the stack file step 9
brings up; the C25 pins were judged only on the file the checkout replaced, and `up -d dedalo
backup` (no `--no-deps`) then converged postgres to the release's pin — a data-format major
crossed under an update, outcome `rolled_back` after a refused volume. Now step 4b judges the
release commit's stack file (`git show <ref>:<stack file>`) when the clone already holds the ref
(`--check` included), and `build_image` judges the file on disk AGAIN right after the checkout,
before the build, rebuilding the reconcile queue from it. A major mismatch there is `refused /
service_major_mismatch` with the previous checkout (and its stack file) restored, nothing built,
re-pinned or recreated (the dump of step 5 and the rollback tag of step 6 may already exist).
A same-major pin the release moves is reconciled by step 7b like any other drift. Pull mode
unchanged. Gate: `image_update_script_native` (RCD-12 block: stub + REAL git cases).

**Addendum 2026-11-30 (W9 review S2-4):** the refusal id never reached the wire through `coordinates` (they never serialize). Superseded by WC-2026-11-30-image-request-refusal-details: `update.image_request_refused` with `details.refusal`; walk / data_version are log-only.

## Addendum 2026-12-17 — the full stack's site is re-rendered by the new image (RCZ-030)

`last_outcome.detail` gains `site_render_failed` (closed enum `OUTCOME_DETAILS`). Step 7c of
`deploy/dedalo-image-update.sh`: when the stack serves `deploy/nginx.docker.generated.conf`, the
NEW image renders it from the install record (`.dedalo-install/`, on stdin to
`scripts/ops/stack_site_render.ts`, network-less one-off container). `status: failed`, nothing
re-pinned, the previous site in place: the image refused the record (broken, foreign, an answer
the site needs is absent — no value invented at update time), the new site failed `nginx -t`, or
the previous site could not be copied aside or the new one put in place. `status: failed` with this
detail ALSO means: a previous site an interrupted run left (`….pre-update`) could not be put back
or nginx could not be recreated on it — nothing re-pinned, and the served site may NOT be the
previous one; the copy is kept and the host updater's next pass retries (`--recover`). The
host updater's own `--recover` (no pin marker) runs without a request: it records NO outcome —
it says the failure, exits non-zero (3 when only the site failed — no checkout left to settle)
and retries on the next pass. A checkout it cannot put back is refused after the previous site's
bytes went back; nginx is recreated on them (and the copy dropped) by the pass that puts the
checkout back, under the operator's stack file. A `rollback_failed` whose nginx could not be recreated on the previous
site keeps the copy the same way.
`status: rolled_back` with this detail: the engine came up healthy but nginx could not be
recreated with the new site — the previous image, pin and site are back. An unstamped (or
foreign-stamped) site is kept and named with the command that renders it by hand; it never
refuses the update. A byte-identical render touches nothing. Gates: `image_update_script_native`
(RCZ-030 block), `install_stack_nginx_native` (the renderer and its entry).

**Version skew of the new detail (who records it).** Every path that emits `site_render_failed`
leaves the FROM image pinned — except a `rollback_failed` whose re-tag or re-pin failed (TARGET
still pinned, so the TARGET engine records it, and it knows the detail) — so the outcome is
recorded by the FROM engine (the host updater's
`channel_oneoff`, then the running engine). An engine older than this addendum validates
`detail` against its own closed `OUTCOME_DETAILS`, rejects the outcome, and the request is later
settled as `failed / interrupted` by the orphan sweep: the panel shows *interrupted* and the real
cause is only in the updater's journal (`dedalo-image-updater` unit). It is right from the second
update on (the FROM engine then knows the detail). A reader that keeps `status` and maps an
unknown `detail` instead of rejecting the outcome is the durable fix for every later addition:
addendum 2026-12-18 below.

## Addendum 2026-12-18 — an id from another release no longer hides what is known (Z7a review 2 #7)

- `last_outcome.detail` gains `unknown_detail` (`UNKNOWN_OUTCOME_DETAIL`, deliberately outside
  `OUTCOME_DETAILS`: no script writes it). A well-formed machine id (`[a-z][a-z0-9_-]{0,63}`) this
  engine does not know — a newer host script's, or one a newer engine stored before a rollback —
  reads as it; the outcome is recorded with its own `status` and answers its request. The
  original id is neither stored nor served; the cause is in the host updater's journal.
- Same class, same treatment, for the channel's other DESCRIPTIVE enums: `last_outcome.mode`,
  `host_updater.mode` and `host_updater.verify` read `null` (already in their shape) for an unknown
  id. Before, one unknown `verify` dropped the whole heartbeat: `host_updater.state` read `absent`
  and every request was refused. `null` with `state: 'alive'` is therefore a new combination; it
  says "not known here", never that a signature check ran.
- UNCHANGED, refused whole: an unknown `status`; any unknown value in a request (it is an
  instruction); a value that is no machine id (wrong type, empty, over 64 characters, other
  characters), which is malformed, not newer, and is never echoed.
- **What this does NOT do.** Engines already released keep the closed reader: an update FROM one of
  them still shows *interrupted* for `site_render_failed`, and for any later detail. The tolerance
  starts with the first update whose FROM engine carries this addendum. A new KEY in an outcome or
  a heartbeat is still refused whole by an older engine (closed shapes), so a host-written field
  cannot be added without that cost.
- Gate: `image_update_channel_native` ("version skew": every status × an unknown detail, the
  malformed ids, a stored file, and one disposition per field of the three files).

## Addendum 2026-12-20 — a flat certificate pair is moved before anything changes (P3-18)

`last_outcome.detail` gains `cert_migration_failed` (closed enum `OUTCOME_DETAILS`), `status:
refused`. The shipped stack files mount `deploy/certs/served` into nginx, not `deploy/certs`.
Step 4c of `deploy/dedalo-image-update.sh` runs before the backup: when `deploy/certs/fullchain.pem`
is a regular file (a stack installed before 2026-12-20), the tree's generator
(`deploy/dedalo-tls-rotate.sh --mode migrate`) moves the pair into a generation — the same bytes,
nothing issued, nothing reloaded, the top-level names left as relative links that the old mount
resolves identically. A pair it refuses (its key is not the certificate's), or one still flat
after it, is this refusal: nothing backed up, re-pinned or recreated. `--check` names the move
and makes none; since 2026-12-23 (RDA-356) it judges the pair as the real run does and refuses
with the same detail. Version skew: an engine older than addendum 2026-12-18 shows *interrupted*; a
later one `unknown_detail` until its own release knows this id. Gate: `image_update_script_native`
("the served certificate's layout").

## Addendum 2026-12-23 — an earlier installer's Let's Encrypt override is brought up to date (owner ruling 2026-12-23)

`deploy/dedalo-image-update.sh` step 1c rewrites `compose.override.yaml` with this checkout's text
when an earlier installer wrote it and nobody edited it: its first line is the docker route's stamp
AND the sha256 of the rest is one of the texts an installer wrote (`deploy/dedalo-image-lib.sh
DEDALO_INSTALL_OVERRIDE_FORMER`). The stamp alone survives an edit, so it proves nothing. Any other
file is kept and named. The host updater does the same at the start of a pass, except while a build
has the checkout on another release: a pre-pin override made every compose call refuse, so the pass
ended before it could run the update. Every update of such a stack then runs `up -d --no-build
--no-deps certbot` (step 7b) and `… nginx` (step 10); compose recreates them only when their
definition changed. `last_outcome.detail` keeps its enum: `service_pin_failed` (`status: failed`,
nothing re-pinned) now ALSO means the override could not be written or the renewal service could
not be started; `site_render_failed` ALSO that nginx did not stay up on the new override.
`--check` judges the stack over the text a real run would write and changes no file. Gates:
`operator_image_pin_tripwire` 7, `image_update_script_native`, `image_updater_host_native`.

## Addendum 2026-12-23 — an image update runs the ancillary phase; `ancillary_failed` (RDA-261, owner decision)

After the health check went green and the pin is confirmed, `deploy/dedalo-image-update.sh` runs the
engine's ancillary phase once in the new container (`scripts/ops/ancillary_phase.ts`), then restarts
the engine. `last_outcome.detail` gains `ancillary_failed`, always with `status: green`: the new
version stays, and the tools registry, the search stores or the media rules are still owed. An engine
without the id reads it as `unknown_detail`, the status standing. The panel shows that outcome as a
warning with the command that runs the phase again (`--ancillary`). `green / healthy` now also means
the phase finished. The script's exit code for `ancillary_failed` is 3. Gates:
`image_update_script_native` (RDA-261), `update_run_ancillary_native`, client `test_update_code`.

## Addendum 2026-12-24 — nginx holds the copy script of the engine that runs; an edited site is kept (RDA-877, RDA-878, RDA-883)

Host behaviour only: `last_outcome` keeps its enums. After a healthy update nginx is also recreated
when its container still holds the previous release's `deploy/dedalo-media-rules.sh` (a file mount is
pinned at container start). A rollback, a run that failed after it recreated nginx, and `--recover`
after a kill over the new site put the previous release's script back into the checkout (from the running nginx, else from the tag
`v<from>`) and recreate nginx on it; when none is found, the message names the loss and the way out.
The generated site carries the sha256 of its own text on line 2: an edited one is kept, one from
before that line is replaced and kept as `….replaced`. Its body limits are the
`DEDALO_PROXY_BODY_LIMITS` of `.dedalo.env`; `--site` renders and serves it again on the installed
version. Gates: `image_update_script_native`, `install_stack_nginx_native`.

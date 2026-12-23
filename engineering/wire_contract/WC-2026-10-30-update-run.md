# WC-2026-10-30-update-run — the code update is a journaled run: the manifest carries the walk's plans, /health carries the run

- **Date:** 2026-10-30 (update audit 2026-10-29, design §3, Phase 2; U-01, U-03, U-33).
- **Decision:** DEC-12 (gated: `test/unit/update_run_start_native.test.ts`,
  `test/unit/health_boot_facts_native.test.ts`, `test/unit/update_run_resume_native.test.ts`,
  `test/unit/update_cli_native.test.ts`, `test/unit/client_update_code_render.test.ts`).
- **Shape before (PHP, and TS until now):** `get_code_update_info` answered `{info, files}`. The
  `update_code` widget job ran the code swap alone; the new tree's boot applied every migration
  unconditionally and confirmed the sentinel on a database ping. `/health` carried no update state;
  the panel declared success once `/health` answered the expected version.
- **Shape after (TS):**
  1. `get_code_update_info` gains ONE top-level key, `plans`: an array, ascending, of every
     catalog release above the asker's release triple —
     `{version, compat: 'compatible'|'incompatible'|null, data: 'X.Y.Z', steps: [{kind, min?}]}`
     (`src/core/update/release_plans_wire.ts`). `info` and `files` are unchanged. An older
     consumer ignores it.
  2. The `update_code` job starts an UPDATE RUN (`src/core/update/run/`): the server re-reads
     the master's manifest itself, plans from its `plans` (refusing an item the master does not
     offer), journals the run under `<private>/update/runs/`, and runs the swap as one phase.
     The job's answer is `{run_id, state, note}`; a run that ends short of a confirm fails the
     job (`update.failed` / `update.refused`, the journal's note as the public sentence).
  3. A boot that belongs to a run (its code phase started) skips the boot migration runner and
     the direct sentinel confirm: the run's own phases apply ontology → schema → data →
     ancillary, verify, then confirm.
  4. `/health` gains `update_run: {state}` while a run is recorded (the anonymous wire view; the
     route computes the verdict from the full facts `{run_id, state, target, owns_boot,
     on_target}`, which stay server-side — review #17). It is red (503) when the run ordered a code rollback (`ROLLED_BACK_CODE`) and
     this process still runs the target tree — the supervisor's watchdog then rolls back.
  5. The panel's post-restart poll keeps watching while `update_run.state` is non-terminal, and
     ends on CONFIRMED (success), NEEDS_DB_RESTORE (a backup restore is needed), a rollback (the
     old version answers), or any other terminal state (`update_code_run_failed`).
  6. The `update_code` job's terminal data stays the swap's own envelope —
     `{ok:true, data:{version, release, run_id, state}}` (`run/start.ts codeRunAnswer`), so the
     panel's `resolve_final_frame` hands over to the `/health` poll as before.
  7. **`update_ontology.update_ontology` is an ONTOLOGY-ONLY update run** (`startOntologyUpdateRun`):
     - the superuser only — refused AT THE DOOR (`perm.superuser_required`, `coordinates.door`) by
       the door class `update_run` (`WC-2026-10-30-maintenance-door-classes`), before any fetch,
       lock or journal;
     - the run's own preconditions follow: maintenance is switched ON by the run itself (and back
       to the operator's setting when it ends), a fresh verified backup is required unless the
       new option `waive_backup: true` (journaled), and no other run may be in flight — these
       refusals answer `update.refused` (409) with the run's note;
     - the server's TLD set is the active shared TLDs from its one source; the request's
       `files[].tld` only NARROW it (`matrix_dd` always rides); the request's `server` selection
       is ignored (the server holds its sources, `WC-2026-10-30-update-sources-server-held`);
     - success answers `{data:true, msg, errors?, run_id, root_info, census?}` — `msg`/`errors`
       are the import door's own lines per source, `census` the import census
       (`WC-2026-10-30-ontology-import-census-restore`); a failed import answers `update.failed`
       (503) with the run's note, no longer `maintenance.action_failed`.
- **Reason:** one versioned, journaled, resumable process per update (U-03/U-10): the ontology
  precedes the schema (D-1), a failed migration is a failed phase and never a confirm (U-01), and
  an automatic rollback happens only within one data model (D-2).
- **Gate reconciliation:** TS-only and additive; the frozen store holds no code-manifest or
  `/health` interaction. No re-harvest.

## Addendum 2026-10-30 (Phase 2 review + the full drill, `test:update:full`)

- **Each schema phase applies its own release's migrations** (drill B2): `runMigrations({throughRelease})`
  stops at the first file the ledger dates to a later release. A walk 7.0.1 → 7.1.0 applies 7.0.2's
  files in `7.0.2 schema` and 7.1.0's in `7.1.0 schema` (after the 7.1.0 ontology step), so the
  rollback predicate judges every file by its own release's compat. The boot (no run) still applies
  every pending file. Gate: the drill's RUN 2 + `update_run_resume_native`.
- **NEEDS_DB_RESTORE blocks new runs until a human closes it** (drill B3/B4, D-2): a start is refused
  `update.refused` rule `restore_pending`. `bun run update abort <note>` with no run in flight closes
  it (journal gains `restore_closed: {at, note}`); the restore report's last action says so (it said
  "Mark the run as MANUAL", which `transition()` refuses — the state is terminal). Gates:
  `update_run_resume_native` (B4), `update_cli_native`, the drill's RUN 3.
- **A release's default ontology step is skipped without a source**: inside a code run, a release
  that declared no steps has its `ontology` phase end `ok` with evidence `{skipped: 'no ontology
  source is configured'}` when no source is configured. A declared step, and the panel's
  ontology-only run, still fail. Gate: `update_run_ontology_phase_native`.
- **`update_code.restore_code` carries `waive_backup`** (the destructive door's waiver, WC
  2026-10-30 maintenance-door-classes): the restore modal offers it on the update modal's
  predicate (`backup_waiver_check`) and always sends the boolean. Gate: `test_update_code.js`.
- `/health` `update_run` is `{state}` on the wire (review #17; see item 4).

## Addendum 2026-10-30 (final review)

- **A walk with no post-swap schema phase ends with one** (review #3): `plan.ts withTargetSchema`
  appends `{release: <target>, step: {kind: 'schema'}}` when no `schema` phase follows the code
  phase (a dev build over the same triple, a prerelease to its release), so the target's own
  migrations are applied inside the run and judged by the rollback predicate. Gates:
  `update_run_resume_native`, `update_run_state_machine_native`.
- **A data phase runs only its own rung** (#2): `run/data_rung.ts rungVerdict` — at the rung's
  target the phase is ok with evidence `{already_applied: true, data_version}` (a resume after the
  rung committed); at its source it runs; anywhere else it fails `{summary}` and runs nothing.
  Gate: `update_run_data_rung_native`.
- **The run checks it still holds the lock** (#8): `UpdateRunLock.held()` (pg_locks on the reserved
  session). A lost lock stops the run before the next phase, that phase left `running` — resumable,
  never a failure exit. The boot resume retries a held lock every 30 s for two hours (#10).
  Gate: `update_run_resume_native` (review 2026-10-30 (3)).
- **A destructive job re-checks the journal under the lock** (#9): `holdUpdateRunLock` refuses
  `run_in_flight` (a run's restart window, where the lock is free). Gates:
  `update_door_precondition_class_tripwire`, `repair_script_preconditions_native`.
- **The tools registry write must land** (#11): an item with `writeFailed` fails the ancillary
  phase; an invalid register.json stays reported only. Gate: `update_run_ancillary_native`.
- **The run's ontology phase requires file digests** (#14): a source whose manifest publishes no
  sha256 for a selected file fails with "publishes no file digest for …" before the door. Gate:
  `update_run_ontology_phase_native`.
- A resumed run acts as SUPERUSER, which is the starter: only SUPERUSER_ID may start one (#4, no change).
- **Second final-review pass (wf_04648a58-35f):**
  - the boot resume re-reads the journal once it holds the lock, and resumes nothing when the run
    ended (or changed) while it waited;
  - the needs-restore flip is read back (`assertSentinelStatus`); when it did not land, the
    model-crossing phase does NOT run: it is journaled `skipped` `{not_run: true, summary}` and the
    run fails on its own terms (ROLLED_BACK_CODE — the model was not crossed);
  - `UpdateRunLock.release()` on a dead session resolves (the lock went with the session);
  - `update_catalog.json`: a schema/data/ancillary step declared before `code` is refused
    (`step_placement`) — the planner runs those after the swap only.
  Gates: `update_run_resume_native`, `update_run_data_rung_native` (dataPhase wiring,
  isDefaultOntologyStep, assertSentinelStatus), `update_run_state_machine_native` (dead session),
  `update_catalog_json_tripwire`.
- **Third pass (wf_4bd66a8c-43e):** the lock's reserved session sets `idle_session_timeout = 0` and
  `idle_in_transaction_session_timeout = 0` (the idle holder is never reaped) and exposes its `pid`; a
  phase re-checks the lock AFTER it ran too (lost while running → left running, not settled ok); a
  start re-checks the journal under the lock (`run_in_flight`); the image updater's pin marker is
  owned from its mv (a signal during its sync settles it). Gates: `update_run_resume_native`,
  `update_run_data_rung_native` (the real productionRunEffects: data runner, sentinel read-backs,
  backup refusal/waiver), `image_update_script_native`.

## Addendum 2026-11-01 — `plans[]` entries carry `declared`

Item 1's entry shape gains a required `declared: boolean` (the master's `ReleasePlan.declared`);
an entry without it fails the whole read. Why, and the backup step's refusal now ending the run
`REFUSED` (`update.refused`): `WC-2026-11-01-update-plan-declared`.

## Addendum 2026-11-12 (T1-25) — code-only and same-triple runs are not counted as crossings

No JSON shape changes; the run's terminal STATE does (`/health` `update_run.state`, the panel's
job end, `bun run update check`'s verdict). Owner ruling 2026-11-11: a code-only release (no
`compat` — its default `ontology`/`schema` steps, or the target-schema phase the planner appends;
see the review addendum below for what that holds after the line start `7.0.0`) and a same-triple run (a prerelease → its next prerelease or its stable,
a nightly reinstall: the walk is empty) are NOT a data-model crossing. Such a run failing after
the swap now ends `ROLLED_BACK_CODE` (was `NEEDS_DB_RESTORE`), and the rollback sentinel is never
flipped to `needs_restore` before its phases. The predicate (`run/rollback.ts`
`phaseCrossesModel`): a post-swap, non-skipped database phase crosses iff its release is WALKED
(triple above the installed one) AND its plan is `incompatible`, absent (never assumed
compatible), or code-only yet DECLARING a database step (a contract fault). An unreadable
installed release counts as walked. Runs that already ended `NEEDS_DB_RESTORE` are not
reclassified. Gates: `rollback_predicate_native` (owner ruling describe),
`update_run_resume_native` (T1-25 cases), `update_docs_claims_tripwire` (C3 `none`/`same_triple`).

## Addendum 2026-11-12 (T1-25 review) — the ruling is not a model guarantee

No shape or state change. The addendum above first stated both cases as model guarantees; neither
held for the shipped ledger. After the
line start `7.0.0`, a migration needs a release that declares `compat` and an `incompatible` one an
`incompatible` release (`migration_content_hash_tripwire`), so a code-only release past `7.0.0`
cannot move the model. The line start itself carries `incompatible` migrations with no catalog
rung, and the builds of one triple are not held to one data model (`7.0.0-beta.8` added the
`incompatible` `0015_dd_ontology_machine_names.sql` over `7.0.0-beta.7`): a same-triple run is NOT
COUNTED as a crossing by the ruling, and its automatic rollback can put back a build that does not
fit the database. No gate refuses an `incompatible` migration added to a triple after its first
build (open, owner decision). Gate on every statement of these rules: `update_docs_claims_tripwire`
C11 (measured against `install/db/migrations.lock.json` and the catalog).

## Addendum 2026-11-13 (owner ruling C33) — `verify[]` entries may carry `offer`; the `host_units` predicate

- The journal's post-verify entries (`journal.verify[]`, the file under `<private>/update/runs/`
  and `bun run update status --json`) gain an OPTIONAL `offer: string` — a ROOT command the run
  names but never runs. It rides only an `ok` verdict: an offer is something to do after a verified
  run, never a failure.
- `RUN_VERIFY_PREDICATES` gains `host_units` (after `data_model`): on a production systemd
  instance (the server drop-in names `DEDALO_WRITABLE_ROOTS_MANIFEST`, C32) it compares the host's
  `/etc/systemd/system/<template>` files with this release's render of `deploy/systemd/` (any OS
  row). ALWAYS `ok` — the run is the service user and never writes `/etc/systemd`; when a template
  differs or is absent, `offer` = the manifest's `refresh` (`sudo <bun> run
  <tree>/scripts/ops/host_units_refresh.ts --instance <i>`). Not a systemd instance: `ok`, "no unit
  templates to compare". The `/health` wire view is UNCHANGED (`update_run: {state}` only — a host
  path never rides the anonymous probe).
- `bun run update status` prints one `  verify <id> — ok|RED: <detail>` line per verdict and a
  `    to do (as root): <offer>` line under a verdict that carries one (`scripts/update.ts`).
- Gates: `update_run_state_machine_native` (host_units predicate + `readHostUnitsState`),
  `update_cli_native` (status), `update_docs_claims_tripwire` C9 (the documented predicate lists).


## Addendum 2026-11-14 (C32/C33 review gap) — the shared template upgrade DEFERS to the siblings

- `scripts/ops/host_units_refresh.ts` / `refreshInstanceUnits`: a template of an earlier shipped
  release is upgraded ONLY when every other registered instance on the host already runs this
  release's drop-ins and manifest (rendered from its own install record, byte-equal on disk).
  Otherwise it is KEPT: `UnitsRefreshReport` gains `deferred: string[]` (the kept template paths)
  and `blockers: {instance, reason, refresh?}[]` (each sibling not there yet, with its own
  re-render command; no command when its record cannot be read), the CLI prints one
  `kept      <path>` line per deferred template and `next` carries the sentence naming the
  blockers. The same decision drives the installer's `host_units` step (its line says `KEPT (...)`
  and names the blockers; its verify accepts the kept render; the Review's command list is
  unchanged). The update run's `host_units` predicate and its `offer` are UNCHANGED — the operator
  runs the offered command, which now tells them which sibling to re-render first.
- Why: `dedalo-ts@.service` runs `ProtectSystem=strict` and reads its writable roots from the
  drop-in; upgrading the one shared template under an instance whose drop-in has no
  `ReadWritePaths=` would run that instance read-only at its next restart.
- Gate: `install_host_steps_native` "THE SIBLING LAW" (two instances, one legacy: refresh deferred
  then upgraded by the legacy instance's own refresh; the step keeps the template and completes;
  an unreadable sibling record blocks). Docs: `docs/install/multi_instance.md` (Re-rendering the
  units), `docs/install/production.md` (`host_units`), `engineering/PRODUCTION.md`.
- **Same day, review of the above — the blocker's REMEDY is judged on the sibling's TREE.** The
  first cut named the sibling's own command alone (`<its tree>/scripts/ops/host_units_refresh.ts`),
  which on a sibling still on an earlier release is a MISSING FILE (the script shipped with this
  release), and whose own refresh would render ITS release's drop-ins — never byte-equal to this
  render, so the blocker could never clear by running it. Each `blockers[]` entry now carries
  `remedy` (`units.ts siblingTreeVerdict` → `siblingRemedy`): the command alone when the sibling's
  tree holds the script AND its `build_info.txt` sha equals this source tree's (`same_release`);
  "update that instance to this release first (its Maintenance panel), then re-render it as root:
  …" when the script is absent (`no_command`) or the stamps differ (`other_release`); "make sure
  its tree runs this release … then …" when a stamp is a checkout's placeholder (`unknown`). The
  sentence (`deferredTemplateSentence`, the step's line, the CLI's `next`) composes `reason — remedy`.
  The update run's `host_units` detail (`legacy` / `differs`) now ends with the law: on a
  multi-instance host the offered command keeps a shared template until every instance runs this
  release, names each one to bring there first, and the offer stands until the last is re-rendered.
  **A corrupt or other-schema sibling record** is a blocker too: `siblingBlocker` catches a
  throwing reader (the CLI's `readHostRecord` refuses `install.state_conflict` on it) and names the
  sibling with this module's own sentence — the refreshing instance's own drop-ins and manifest
  are still rewritten (before: the throw escaped `refreshInstanceUnits`, nothing written, the
  refusing instance unbootable until an unrelated record was repaired). Gate cases added to "THE
  SIBLING LAW" (remedy per verdict, through the refresh and `siblingTreeVerdict`; corrupt JSON and
  other-schema plan → blocker, own files rendered); `update_run_state_machine_native` host_units
  (the clause).
- **2026-11-27 — `host_units` on a hand-deployed instance: `hand_managed`, no offer.** A
  no-manifest instance was `legacy` with `--instance <basename(dirname(tree))>` — but install_dir is
  an operator answer (default `/home/ded_<i>`), and a hand-deployed `dedalo-ts@master7.dedalo.dev`
  got a command `units_refresh.ts` always refuses. The instance is now read from the RUNNING UNIT
  (`/proc/self/cgroup`, `host_units.ts runningUnit`): `dedalo-ts@<i>` with `<i>` of
  `INSTANCE_PATTERN` (now the leaf `src/core/install/instance_name.ts`, shared with
  `units_refresh.ts`, whose drifted private regex is gone) → `legacy`, offer `--instance <i>`; any
  other service unit → `hand_managed` (`unit`, `templates`): `ok`, NO `offer`, guidance to open
  `ReadWritePaths=` in the instance's own drop-in; unit unreadable → `legacy` with the literal
  `--instance <i>` placeholder (cannot tell). Gates: `update_run_state_machine_native` host_units +
  readHostUnitsState; `install_host_steps_native` (refresh refuses `master7.dedalo.dev`, `a-b`, `7abc`).
- **2026-11-27 (later) — the log says every notice; a placeholder is never an offer.** The server log
  said only verdicts with an `offer`, so `hand_managed` guidance reached only the journal and
  `update status`. A verdict now carries `notice` (an offer, or guidance without one: `legacy`,
  `differs`, `hand_managed`) and the log says every ok notice; `notice` is the log's — stripped before
  the journal, whose `verify` shape is unchanged. `legacy` carries `named`: unit unreadable →
  `named: false`, the `--instance <i>` command stays in the sentence (with "put the instance name in
  place of <i>") but is NOT the `offer` — a pasted `<i>` is a shell redirection, not a command. Gates:
  `update_run_state_machine_native` host_units (notice/named), `update_run_resume_native` (logged once,
  journal without `notice`).

## Addendum 2026-11-28 (RC delta audit RCD-10) — `host_units` on the container image layout

- A tree that ships NO `deploy/systemd/` (the container image: the Dockerfile COPY allowlist
  omits `deploy/`, audit OPS-01) with no `DEDALO_WRITABLE_ROOTS_MANIFEST` named is "not a systemd
  instance": `readHostUnitsState` answers `not_systemd` and the predicate is `ok`, "no unit
  templates to compare". Before: the template listing threw ENOENT, the predicate was RED
  ("post-verify host_units could not be read") and EVERY run on a docker install (ontology-only
  included) ended `FAILED_PRE_SWAP` after its work had actually landed.
- Only ABSENCE is that layout: any other read failure of `deploy/systemd` (not a directory, no
  permission) still throws → RED. A NAMED manifest whose tree lacks the templates is a broken
  systemd tree, never folded into `not_systemd`: still RED. Journal/`/health` shapes UNCHANGED.
- Gate: `update_run_state_machine_native` "RCD-10" (scratch tree without `deploy/`: state + the
  whole `verifyRun`; `deploy/systemd` as a file → throws; manifest named + no templates → throws).

## Addendum 2026-11-28 (RC delta audit RCD-11) — an unclosed `NEEDS_DB_RESTORE` run is never confirmed by a restart

- `readBootRun` (run/boot.ts): with no run in flight, an unclosed `NEEDS_DB_RESTORE`
  run (`unclosedRestore`) is the boot's run, `restorePending: true`, owning NO migration (the boot
  runner runs as before). `bootRunDecision` gains `confirmSentinel` (true only when no run claims
  the boot); `resumeRun` is false for it. `settleBootConfirmation` (server.ts's one post-listen
  call) resumes, confirms directly, or — for that run — does neither and logs the `update abort`
  instruction. Before: the terminal run claimed nothing, the next ok boot of the same tree
  (OOM, reboot) confirmed the `needs_restore` sentinel, ran the Publication API push, pruned
  restore points and dropped `update_run` from `/health`.
- `/health` `update_run` keeps reporting that run across restarts (`state: "NEEDS_DB_RESTORE"`);
  `owns_boot` (internal facts) is false for any terminal run (`runFactsOf`).
- Sentinel: `markCrossingSentinel` writes `needs_restore_run: <run_id>` with `needs_restore`
  (new optional field; absent on a failed-boot-migration `needs_restore` and on older sentinels;
  the rollback script reads only `status`).
- Unchanged: a `needs_restore` sentinel with NO unclosed run (a boot-migration failure outside a
  run, or after `update abort`) is confirmed by the next ok boot of the same tree (human repair).
- Gate: `update_run_boot_native` "RCD-11" (scratch runs root + sentinel: restart → sentinel stays
  `needs_restore`, hook uncalled; after `closeRestore` → confirmed, hook once; no-run control
  confirms; facts; crossing names the run). `boot_confirm_after_hook` server wiring pin moved to
  `settleBootConfirmation`.

## Addendum 2026-11-28 (RC delta audit RCD-32) — the `legacy` offer names the registry's instance

- `readHostUnitsState` `legacy` (pre-C32 instance: templates on the host, no manifest named):
  `refresh`'s `--instance` is the ONE host-registry entry (`/var/lib/dedalo-install/instances/<j>.json`,
  root 0644) whose `install_dir` (path-normalised) is the tree's parent; the entry's `instance`, or
  its file name when it has none. Before: `basename(dirname(tree))` — `ded_<i>` on the installer's
  default `/home/ded_<i>/dedalo`, so the offered refresh refused ("no production install record")
  on every such instance and the template upgrade never applied.
- No entry or several: `instance: null`, `--instance <i>` (never a guess), and the `host_units`
  detail names the registry dir and the install folder and says to put the instance's name.
- State shape: `legacy` gains `instance: string | null` and `installDir`. Journal `verify[]`
  (`offer`, `detail`) and `/health` shapes UNCHANGED. New read seam `listDir`.
- Gate: `update_run_state_machine_native` "RCD-32" (scratch trees at `<scratch>/home/ded_zzrcd32/dedalo`
  and a custom folder; registry via seams: default layout → `zzrcd32`, custom + trailing slash +
  no `instance` field → file name, unregistered → `<i>` + sentence, ambiguous → `<i>`).

## Addendum 2026-11-28 (merge of RCD-32 with the 2026-11-27 `hand_managed` entries) — one instance rule

- The two fixes of the `legacy` `--instance` name compose: the RUNNING UNIT first
  (`/proc/self/cgroup` → `dedalo-ts@<i>` of `INSTANCE_PATTERN`), the HOST REGISTRY (RCD-32) only when
  the unit cannot be read; a readable non-installer unit → `hand_managed` (unchanged).
- State shape: `legacy` is `{ instance: string | null, installDir, refresh, templates }` — `named`
  is gone, `instance !== null` is it. `instance: null` (unit unreadable AND no single registry entry)
  → `--instance <i>` said in the detail (unit + registry dir + install folder named), NOT offered.
  This supersedes RCD-32's "unregistered → `<i>` offered".
- `notice`: every offered kind (`legacy`, `differs`, `manifest_predates_plan`) plus `hand_managed`.
- Gates: `update_run_state_machine_native` host_units + readHostUnitsState + RCD-32 (unregistered
  verdict: no offer, `<i>` in detail).

## Addendum 2026-12-23 (RC deep audit RDA-075, RDA-088)

- **A lost lock is its own outcome.** `DriveOutcome` gains `{state: 'lock_lost', journal, why}`; before,
  a lock lost in a live process answered `restarting` (a shutdown), and the ontology job ended
  successfully with `msg: 'OK'`. The phase stays `running` in the journal (unchanged). A STARTED run
  then resumes in the same process (the boot's own resume, lock re-taken within ~48 s), except when cut
  in its `code` phase. Not resumed: the job fails `update.failed`, rule `run_interrupted`, its public
  message naming the cause, that maintenance is on, and the restart that resumes it. A lock lost during
  a BOOT resume is a failed settle: the post-listen loop resumes it again.
- `update_ontology` / `update_code` job data: never built from a run that did not finish
  (`ontologyRunAnswer` refuses a journal that is not `CONFIRMED`; `codeRunAnswer` one with no swap envelope).
- **Every code swap owes `schema` and `ancillary`** (`plan.ts withOwedPhases`): a plan whose steps after
  `code` lack one gets it, for the target triple. A same-triple run is `code, schema, ancillary`
  (was `code, schema`). A run planned by an older tree is closed by the target tree when it settles the
  code phase, so `journal.plan` may grow once there.
- Gates: `update_run_resume_native` RDA-075 ×2, RDA-088, #8, (5) #7; `update_run_start_native` RDA-075;
  `update_run_state_machine_native` planner.

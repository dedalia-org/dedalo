# STAGING_VALIDATION.md — exercise the ops hardening before production

The foundation audit (COVERAGE.md) named this its single biggest coverage hole:
the operations work (supervision, graceful shutdown, socket guard, migrations,
backup, pool posture, observability) is **code-verified and unit-tested but
never exercised through a real restart / failover**. Unit tests can't prove a
systemd unit restarts a dead process, that a SIGTERM actually drains in-flight
requests, or that a pool reconnects after Postgres bounces.

Run this once on a staging box that mirrors production (systemd, a reverse
proxy, its own Postgres + RAG pgvector, and — during coexistence — a PHP
install against the shared matrix DB). Each check states the action, the
**observable** to confirm, and the pass bar. Operating procedures and config
keys live in `PRODUCTION.md`; this page only validates them. Nothing here
writes real records — use a staging DB or scratch surfaces.

Legend: ▢ to run · ✅ pass criterion · ⚠ known limit.

---

## A. Boot, supervision, health (PRODUCTION §1–2)

**A1. Clean boot under systemd.**
▢ Install the `deploy/` units, `systemctl start dedalo-ts`, `journalctl -u dedalo-ts -f`.
✅ Boot echoes the Bun version (S2-36) and the resolved socket path; migrations
run (see D1); `/health` answers.
```
curl --fail --unix-socket /run/dedalo/dedalo_ts.sock http://localhost/health
# expect: 200 {"result":"ok","db":"ok"}
```

**A2. Watchdog restarts a hung/dead process.**
▢ `systemctl kill -s SIGKILL dedalo-ts` (simulate a crash), watch the journal.
✅ `Restart=always` brings it back within seconds; the watchdog timer's
`curl --unix-socket … /health` probe passes again on the next 30 s tick.
▢ Wait until the unit has been up for 15 minutes: the shipped watchdog skips a red
probe during its first 900 s (`--grace 900`), and the SIGKILL above started that
time again. Then stop Postgres (leave the server up).
✅ `/health` flips to `503 {"db":"down"}` and the next watchdog tick restarts the
unit. Bring Postgres back → green without a manual restart (A5 covers pool
self-heal). To drill it without the wait, run the watchdog unit's `ExecStart=`
command by hand as root with `--grace 0` in place of `--grace 900`.

**A3. Double-start guard (S2-17).**
▢ With the server running, start a second instance on the **same**
`SERVER_UNIX_SOCKET`.
✅ The second process probes the live socket with `connect()`, finds it
answered, and refuses to start (**exit 1**) — it does not steal the socket.

---

## B. Graceful shutdown & drain (PRODUCTION §2, S2-17)

**B1. In-flight request survives SIGTERM.**
▢ Start a slow legitimate request (a large export or a tool action), then
`systemctl stop dedalo-ts` mid-flight.
✅ The server stops accepting **new** connections but the in-flight request
**completes** within `SERVER_SHUTDOWN_GRACE_MS` (default 10 000); the client
gets a real response, not a reset. Journal shows the ordered teardown:
scheduler cadences stopped → drain → pool closed → socket unlinked → exit 0.

**B2. Background work is marked, not lost.**
▢ Trigger a media transcode, SIGTERM before it finishes.
✅ The transcode's pfile is marked `interrupted` (not left `running`); the
boot reconcile (D3) or the sweeper heals it. Dying background tool jobs are
journaled.
⚠ Diffusion **runners** are separate processes and survive by design — confirm
a mid-publish runner keeps going across a server restart and the sweeper heals
any orphan.

**B3. Socket is released.**
✅ After exit, `/run/dedalo/dedalo_ts.sock` (the `SERVER_UNIX_SOCKET` of `../private/.env`) is gone (unlinked) — the next boot is clean
and A3's guard has nothing stale to probe.

---

## C. Reverse proxy, timeouts, streaming (PRODUCTION §3)

**C1. Socket-only serving through the proxy.**
▢ Front the socket with the site the installer generated (a hand-built box:
`deploy/nginx.conf`, PRODUCTION §3 — never a reduced sketch); drive the client
through the proxy end-to-end (log in, edit a record, run a tool).
✅ Everything works over the socket; the dev TCP port is **not** exposed.

**C2. Slow request is not killed mid-handler.**
▢ Run the slowest legitimate request you have (largest export / heaviest
search) through the proxy.
✅ It completes. `SERVER_IDLE_TIMEOUT_S` (255) and the proxy
`proxy_read_timeout` (≥ 300 s) both clear it — neither hop resets it. This is
the regression the 255 s idleTimeout fixed (Bun's silent 10 s default).

**C3. Streaming passes through.**
✅ An SSE diffusion follow and an NDJSON export stream incrementally with
`proxy_buffering off` — the client sees progress, not one buffered dump.

**C4. Proxy-hop / XFF.**
✅ `TRUSTED_PROXY_HOPS` equals your proxy count: a failed login throttles on the
**real** client IP, not the proxy's (test from two client IPs behind the proxy).

---

## D. Database pool, migrations, statement timeout (PRODUCTION §4, §7)

**D1. Migrations apply at boot (S2-39).**
▢ Point a fresh staging server at a DB with the shared matrix schema present
(PHP-provisioned during coexistence) but no `dedalo_ts_*` tables.
✅ `install/db/migrate.ts` runs `0001_baseline.sql` and records it in
`dedalo_ts_schema_migrations`; a second boot is a no-op (idempotent).
▢ Point a fresh staging server at an EMPTY database.
✅ With the installation's keys set and its `install_status` not `sealed`, the server
REFUSES to start (exit 78, one `[boot] REFUSED — install not finished` line — PRODUCTION
§7.1); the terminal installer (`src/core/install/`, `./install.sh` or `bun run
scripts/install.ts`) provisions matrix/dd_ontology from the vendored seed and seals it,
after which the server boots and applies the migrations.
The former **DEC-19/S2-39 cutover blocker is RESOLVED** (2026-07-09 — see
`engineering/PRODUCTION.md` §7 and `rewrite/COEXISTENCE.md`). Coexistence
caveats: the root password is written Argon2id (TS-login-only until re-set on
the PHP side); `.env` is written with PHP key names.

**D2. Pool exhaustion is loud, not a hang (S2-32).**
▢ Set `DB_POOL_ACQUIRE_TIMEOUT_MS=30000` and `DB_STATEMENT_TIMEOUT_MS=60000`;
generate more concurrent slow queries than `DB_POOL_MAX`.
✅ Waiters surface a loud "no pooled connection within
DB_POOL_ACQUIRE_TIMEOUT_MS" error (not an indefinite stall); `db_pool_waits`
increments on `/api/v1/counters`; a runaway query is cut at 60 s rather than
holding a connection forever.

**D3. Pool self-heals after Postgres bounces.**
▢ `systemctl restart postgresql` under light load.
✅ `/health` blips `503` then recovers; subsequent requests reconnect and
succeed without restarting dedalo-ts. (Pairs with A2.)

**D4. Connection budget.**
✅ With the diffusion scheduler host + N runners + RAG drain + coexisting PHP
all live, `SELECT count(*) FROM pg_stat_activity` stays comfortably under
Postgres `max_connections`. Re-check the PRODUCTION §4 arithmetic against the
real runner count.

---

## E. Observability (PRODUCTION §5)

**E1. Access log.**
▢ `DEDALO_ACCESS_LOG=true`; make a few requests; `journalctl -u dedalo-ts -o cat | jq 'select(.type=="access")'`.
✅ One JSON line per request with `request_id`, `user_id`, `class::action`,
`status`, `ms`.

**E2. Slow-request + error correlation.**
✅ A handler over `DEDALO_SLOW_REQUEST_MS` (5000) warn-logs. Force a handler
error → the client gets a `request_id` and **never** the exception text; the
same id appears server-side with the stack.

**E3. Counters endpoint is admin-only.**
✅ `GET /api/v1/counters` as a global admin returns totals/latency, pool waits,
diffusion queue depths, media headroom, RSS, uptime. As a non-admin (or
anonymous): **404** (S2-37 — the endpoint's existence is not advertised).

---

## F. Backups (PRODUCTION §6)

**F1. Every store of PRODUCTION §6, and a real restore.**
▢ Run `deploy/dedalo-backup.timer` (or the make_backup widget). Then **restore
into a throwaway DB** and diff a sample.
✅ Matrix PG dump is **non-empty** and restores; RAG pgvector dumped
separately; media `original` quality present; `../private/` (`.env`, session
store, `ts_state.json`) captured; on a host that declares a site-builder
instance, store 5 too: `dedalo-backup-site-builder.service` ended without error
and `/var/backups/dedalo-site-builder` holds the instance's declaration,
`secrets/`, workspaces (with their git history), webspaces and audit trail.
Restore one instance on a test host in the order of PRODUCTION §6.1 step 6;
`provision check` exits 0 and the §6.2 check passes for each site.
▢ Failure path: with the server running, change the database role's password in
PostgreSQL (`ALTER ROLE … PASSWORD …`; needs a login that asks for one), start the
backup from the widget at once, then set the old password back. A wrong
`DB_PASSWORD` in `../private/.env` does not work for this: the server reads the
file once, at start, and with a wrong password it cannot serve the widget.
✅ pg_dump fails → the widget surfaces the
pg_dump log tail and **deletes the empty artifact** (no zero-byte "backup"
survives). This is the one the audit cared about most — a backup nobody
restore-tested is the classic silent failure.
⚠ MariaDB diffusion targets have no dump: a re-publish rebuilds additions and
changes, NOT deletions (DIFFUSION_SPEC §8.6). After a restore of the installation's
matrix a record published after the backup stays public. Run
`bun scripts/reconcile.ts run public_tier` (dry), read its list, run it again with
`--apply` to unpublish the ghosts, then re-publish. The restore door reports the dry
run as `held`. On staging: confirm that a dry run reports no ghost, and that a
re-publish rebuilds a table you emptied.

---

## G. Diffusion scheduler placement (PRODUCTION §8)

**G1. Scheduler on a dedicated instance.**
▢ Main web instances: `DEDALO_DIFFUSION_SCHEDULER_ENABLED=false`. One scheduler
instance: enabled.
✅ Web instances serve without claim/sweep cadences but the delete-propagation
executor still registers (deletes still unpublish); only the scheduler instance
claims jobs; `DEDALO_DIFFUSION_MAX_RUNNERS` is not exceeded under a burst of
enqueues (atomic claim).
✅ The queue test seam (`DIFFUSION_JOBS_TABLE`) means CI never touches this
table — confirm staging uses the real table and the flake memory is retired.

---

## H. section_id int migration drill (WC-2026-08-10-section-id-int-canonical)

Before running `scripts/migrate_section_id_locators.ts --apply` on ANY real
install, rehearse the full cycle on a SCRATCH database restored from that
install's own newest artifact. Every step names the scratch database: the
scripts read `DB_NAME` and the process environment wins over `../private/.env`,
so a step without the prefix runs against the LIVE database (RCX-214).

```bash
# 1. restore the install's newest artifact into the scratch database (the
#    engine's restore door: the configured database is never touched)
bun scripts/restore.ts <artifact> --database <scratch_db>

# 2. census (read-only) — record the convertible count
DB_NAME=<scratch_db> bun scripts/census_section_id.ts

# 3. dry-run — the report's residue must be ONLY: external-skip (zenon),
#    token classes documented in the WC entry, null-value metadata
DB_NAME=<scratch_db> bun scripts/migrate_section_id_locators.ts --all --user <id>

# 4. apply — post-verify (independent jsonb_path census) must exit 0
DB_NAME=<scratch_db> bun scripts/migrate_section_id_locators.ts --all --user <id> --apply

# 5. idempotence — a re-run dry-run must report 0 changed rows
DB_NAME=<scratch_db> bun scripts/migrate_section_id_locators.ts --all --user <id>

# 6. census again, on the SWEPT scratch database — the convertible count
#    (str-numeric) must now be 0, every other class unchanged from step 2
DB_NAME=<scratch_db> bun scripts/census_section_id.ts
```

Step 7 is a hand smoke on a server that reads the SCRATCH database and nothing
of the live install. A bare `bun test` or `bun run dev` cannot do it: `bun test`
always repoints to the marked SUITE database (`<DB_NAME>_test`) and the parity
gates replay the frozen fixture store, so neither ever reads the migrated data;
a dev server started without a repoint serves the live database. Start one with
its OWN private directory (a fresh one holding a copy of the `.env` and
`ts_state.json` only, so sessions and state are the rehearsal's — never a copy of
the whole private directory: by default it also holds the backup dumps, and a
second copy of them on the database's volume is how a disk fills), its own socket
and port, and the background
schedulers off (a diffusion run from a scratch copy would publish it).
`MEDIA_PATH` still names the live media tree: the smoke READS media and never
uploads, rotates or deletes a file:

```bash
mkdir -m 700 <scratch_private> && cp -p ../private/.env <scratch_private>/
[ ! -e ../private/ts_state.json ] || cp -p ../private/ts_state.json <scratch_private>/
DEDALO_PRIVATE_DIR=<scratch_private> DB_NAME=<scratch_db> \
  SERVER_UNIX_SOCKET=<scratch_private>/rehearsal.sock SERVER_TCP_PORT=<free port> \
  DEDALO_DIFFUSION_SCHEDULER_ENABLED=false DEDALO_RETENTION_SCHEDULER_ENABLED=false \
  DEDALO_RECONCILE_SCHEDULER_ENABLED=false \
  bun src/server.ts
# 7. app smoke against http://localhost:<free port>: relation search (positive
#    AND negated operators), portal pick, selected states, TM restore of a
#    pre-sweep snapshot (must converge to int — D6.2), projects-filter ACL
#    list as a non-admin user. Stop the server and delete <scratch_private> after.
```

▢ post-verify exit 0 ▢ marker row present in matrix_updates ▢ version
detection still answers 7.0.0 (`getCurrentDataVersion` — the marker must not
shadow it) ▢ census convertible = 0 ▢ smoke green (on the scratch server). Only then schedule the production
window: maintenance ON → fresh backup → dry-run → review → apply → OFF.

## I. Code-update drill (PRODUCTION §12, RELEASE.md)

Rehearse the whole release→install→fail→rollback cycle on the staging box
before the first production code update. Needs a staging code master
(`IS_A_CODE_SERVER`, `RELEASE.md`) and a consumer install running under the
`deploy/` units — including `dedalo-ts-rollback.service` and the
`dedalo-ts-watchdog.sh` probe, with BOTH supervisor scripts installed out of
tree in the root-owned `ROOT_BIN_DIR` (PRODUCTION §2.2/§12 — the units point
there; verify `systemctl cat` shows no `ExecStart` under the instance dir before
starting), and the instance dir owned by the service user under a ROOT-owned
parent (the swap renames only inside it).

**I0. The automated twin (`bun run test:update`).** `scripts/update_drill.ts`
rehearses I1 + I2-class refusals WITHOUT a staging box: a scratch clone gets
the release commit, a real second instance builds and serves it, a git-archive
copy of this checkout under a supervisor loop installs it across the planned-
death restart, and `/health` must answer the new version with the sentinel
`confirmed`. It proves the MECHANISM end to end; it cannot prove the SYSTEMD
half below (OnFailure rollback, watchdog probe, relocated backup root) — those
still need this section's ▢s on a real box.

**I1. Happy path end-to-end.**
▢ Publish a patch release on the staging master (`RELEASE.md` steps 1–7),
then install it from the consumer's update-code panel.
✅ Download → sha256 verify → quarantine extract + dependency install →
smoke boot → swap → restart, all in the journal; `/health` green; the engine
version AND the build stamp both changed; the sentinel
(`<backup root>/last_code_update.json`) reads `status:"confirmed"`.

**I2. Runtime data inside the tree → refusal, named key.**
▢ Plant a `media/` directory inside the consumer's code tree, run the update.
✅ The pipeline REFUSES before any swap, and the refusal names `MEDIA_PATH`
as the key to set; the live tree and the planted dir are untouched.

**I3. Broken release → smoke boot refuses, nothing swapped.**
▢ Build a release whose `src/server.ts` throws at load, publish, install.
✅ The pre-flight smoke boot fails IN QUARANTINE; the update answers a
refusal; the live tree still serves, on the old version; no sentinel with
`status:"pending"` is left behind.

**I4. Post-swap boot failure → automatic rollback.**
▢ Force a boot failure AFTER the swap (e.g. a release that loads but exits at
startup), let `Restart=always` exhaust the start limit (5 in 300 s).
✅ `dedalo-ts.service` enters `failed`; `OnFailure=` fires
`dedalo-ts-rollback.service`; the journal shows the failed tree parked at
`<backup root>/failed_<stamp>`, the backup restored, the sentinel
`status:"rolled_back"` with `rollback_attempted:true`; `/health` goes green on
the OLD version.
✅ A second start of the rollback unit is a NO-OP (once-only guard) — it must
never loop on its own failure.
⚠ The watchdog path (red `/health` + pending sentinel → rollback instead of
restart) is the same script; observe at least one watchdog-triggered run.

**I4b. Crash window W1 → rollback with NO tree at APP_DIR.**
▢ Simulate the worst crash point of the swap: stop the service, move the live
tree into the backup dir yourself (`mv <instance dir>/master_dedalo
<backup root>/backup_<stamp>`), keep the pipeline's sentinel or write one with
`status:"pending"`, `rollback_attempted:false`, `stamp` (the same `<stamp>`:
letters, digits, `.`, `_` and `-`) and that `backupDir` (inside the backup root),
and leave NOTHING at the app path — then start
`dedalo-ts-rollback.service`.
✅ The rollback runs at all (its script lives in `ROOT_BIN_DIR`, outside
the vanished tree — an in-tree `ExecStart` fails here with "No such file");
the journal logs `state 1`; the backup is moved back to the app path; the
sentinel reads `status:"rolled_back"`, `rollback_attempted:true`; `/health`
goes green on the old version.

**I4c. Pre-swap crash → sentinel names a backupDir that never existed.**
▢ With the service running and healthy, write a sentinel with `status:"pending"`,
`rollback_attempted:false`, a `stamp` and a `backupDir` that lies inside the backup
root but does NOT exist (the
pipeline writes the sentinel BEFORE the first rename, so a crash there leaves
exactly this), then start `dedalo-ts-rollback.service`.
✅ The journal logs `state 2 — nothing was swapped, nothing to restore`; exit
0; the live tree is untouched; the sentinel is marked
`rollback_attempted:true`; the unit then restarts the service ONCE (its
`ExecStartPost=`, the same line as after a restore — PRODUCTION §12). A second
start of the unit is skipped (`ExecCondition=`): no second restart, and the
watchdog does not act on the sentinel again.

**I4e. A restore that cannot land never blocks the next one (P1-4).**
▢ Set up I4 (pending sentinel, failed tree live, backup whole), then make the
restore rename fail once: e.g. `chattr +i <backup root>/backup_<stamp>` (or a
read-only bind over the app path's parent entry), and start
`dedalo-ts-rollback.service`.
✅ The unit fails RED; the journal says the failed tree is back at the app
path and the backup is whole; the sentinel still reads `status:"pending"`,
`rollback_attempted:false`. Remove the obstacle (`chattr -i …`): the
watchdog's next tick (or a manual start of the unit) rolls back for real —
`state 3`, `rolled_back`, `/health` green on the old version.

**I4d. A backup root the supervisor does not read is refused up front.**
▢ Set `DEDALO_BACKUP_PATH` in `../private/.env` to a non-default directory INSIDE
the instance folder, e.g. `<instance>/backups/code_other` (no unit edit, no
process-env override), restart, and open the update panel.
✅ The panel's *backup root the rollback services read* line is BLOCKED (ready
false), naming the pinned root, and pressing Update refuses before any
download with "…is not the one this instance's rollback and watchdog units
read…" — on an installer instance AND on the single-unit set (RCY-121). An
update that SWAPS here is a FAIL: the units' `--backup-root` outranks `.env`,
the sentinel lands where no supervisor looks, and a broken tree stays down.
▢ On an installer instance, set the key to a directory outside the unit's writable
roots (e.g. `/srv/other_backups`) and restart.
✅ The server refuses to start: exit 78, one journal line naming
`DEDALO_BACKUP_PATH` and the fix, and no restart loop.
▢ Remove the key, restart, and mount a scratch volume at
`<instance>/backups/code`.
✅ The panel's *code-backup folder on the same filesystem* line is BLOCKED (ready
false) and pressing Update refuses before any download (RDA-077: the swap and the
rollback rename the tree, and a rename cannot cross filesystems).
▢ Unmount it, run one update, and re-run I4.
✅ The rollback finds the sentinel under `<instance>/backups/code` (journal shows
the path) and restores the previous tree.

**I5. Docker channel refuses the swap.**
▢ On a containerized staging stack (`docker-compose.simple.yml`), run the
same code update from the panel.
✅ The pipeline REFUSES the tree swap (the tree lives in the image; a swap
would be discarded on recreation) and the panel shows the image block instead:
the image source, and for the selected release the exact host command. From
the stack directory run `./deploy/dedalo-image-update.sh --version <next tag>
--outcome-file /tmp/outcome.json` and watch it take the `pre-image-update`
backup, anchor `rollback-<stamp>`, pull or build per `.dedalo.env`, re-pin
`DEDALO_VERSION` and go healthy (outcome `green/healthy`, exit 0).
**Rollback drill:** repeat with an image that cannot come up healthy (a build
from a ref whose server entrypoint exits at boot, or a short
`--health-timeout`) and watch it re-tag the anchor as the old version, re-pin
`DEDALO_VERSION` to it in `.dedalo.env` (every other line byte-identical),
bring it back healthy and report `rolled_back` with the backup path, exit 1 —
a "green" report or a `.dedalo.env` still naming the new version is a FAIL.

**I5b. Host updater (opt-in) acts on a panel request.**
▢ `sudo ./deploy/dedalo-image-updater.sh install-units` on the staging host;
wait for the panel to show the host updater *running*; press **Request this
update** on the next release.
✅ Within about a minute the request shows *running on the Docker host*, the
update runs exactly as in I5 (backup included), the panel follows the restart
and shows the outcome *updated*; `journalctl -u dedalo-image-updater` shows one
claimed request and the update script's verdict. Kill the host mid-update
(reboot) and confirm the next pass records the request as *interrupted*
instead of re-running it.

## Sign-off

A staging pass = every ▢ observed, every ✅ met, every ⚠ understood. Until then,
the crash-recovery / failover / pool-reconnect conclusions in the audit are
**code-derived only** (COVERAGE.md "Verification-environment caveats"). File
anything that fails as a REMEDIATION Tier-1 op item and re-run the affected
section.

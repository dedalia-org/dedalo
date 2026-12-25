/**
 * bun-test preload (bunfig.toml [test].preload) — the S1-18 isolation seam.
 *
 * session_store.ts opens its sqlite Database at module init; without this
 * override every `bun test` run shares — and resetSessionStoreForTests wipes —
 * the LIVE ../private/dedalo_ts_sessions.sqlite while the dev server holds it
 * open. The preload runs before any test module is imported, so the env var is
 * visible to the store's readEnv at open time. An externally provided
 * DEDALO_SESSION_DB_PATH (CI, package scripts) wins.
 */
import { afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { atRunEnd, drainRunEnd } from '../helpers/run_end.ts';
import { osTmpDir, runScratchDir, sweepDeadRunScratch } from '../helpers/scratch_dir.ts';

/** The run scratch dir's prefix (marked with its owner pid: test/helpers/scratch_dir.ts). */
const SESSION_SCRATCH_PREFIX = 'dedalo_ts_test_sessions-';

/** One per-run scratch dir shared by the file-path seams below (lazy — only
 * created when at least one override is not externally provided). REMOVED when
 * the RUN ends (C3-65: every run left one `dedalo_ts_test_sessions-*` in the
 * temp dir). Through the run-end door (test/helpers/run_end.ts), NOT a
 * `process.once('exit')`: `bun test` never emits `exit`, so that hook never ran
 * in a test run and the dirs piled up by the thousand (RCY-377). The session
 * store and the state file are this run's own, so nothing outlives the run that
 * made them. A run KILLED before its end cannot remove its dir: the dir carries
 * its owner pid (scratch_dir.ts runScratchDir) and the next run removes every one
 * whose owner is gone. Gate: test/unit/test_tooling_socket_native.test.ts §F (a
 * real child `bun test`). */
let scratchDirValue: string | undefined;
function scratchDir(): string {
	if (scratchDirValue === undefined) {
		// the dirs of runs that were KILLED before their run end (marked, owner pid gone)
		// — in the machine's temp dir: today's runs keep theirs inside their own (run_tmp.ts)
		sweepDeadRunScratch(SESSION_SCRATCH_PREFIX, osTmpDir());
		const dir = runScratchDir(SESSION_SCRATCH_PREFIX);
		scratchDirValue = dir;
		atRunEnd('session scratch dir', () => rmSync(dir, { recursive: true, force: true }));
	}
	return scratchDirValue;
}

// THE RUN END of a `bun test` process: a preload's afterAll fires once, after the last file.
// It drains every task any helper queued through test/helpers/run_end.ts (this file's scratch
// dir, dev_serve_isolation's dirs, the suite run lock) — the one place `bun test` lets them run.
afterAll(drainRunEnd);

// Trust-store isolation seam (2026-10-17, DEV_ROUTE_SERVE §1.2): a developer-route
// install run by a test (the CLI e2e, the resume drill) must never put a scratch
// certificate authority into THIS machine's keychain / system anchors / Firefox
// profiles, nor wait on the macOS password dialog. The trust step's own gate
// (install_dev_tls_native) drives scratch stores through an injected environment.
// Inherited by every installer child the suite spawns.
process.env.DEDALO_TEST_TRUST_STORE_OFF = 'true';

// Harvest transport arming (2026-12-06, OUTBOUND_SPEC §3): the harvesting door honours a
// scripted transport (deps.hop / deps.pinned) only while this is set AND a test seam's scope is
// open (src/core/harvest/transport_arming.ts), and refuses one loudly otherwise. Every gate that fakes a site needs it; harvest_transport_arming_native unsets it
// to prove the refusal. Inherited by every child the suite spawns.
process.env.DEDALO_TEST_HARVEST_TRANSPORT = 'true';

if (process.env.DEDALO_SESSION_DB_PATH === undefined) {
	process.env.DEDALO_SESSION_DB_PATH = join(scratchDir(), 'sessions.sqlite');
}

// Server-state isolation seam (ops-test audit 2026-07-07, same S1-18 shape):
// server_state.ts writes <private>/ts_state.json — the widget round-trip test
// flips maintenance_mode on the LIVE server mid-test, and a killed run leaves
// production in maintenance mode. Point the whole test process at a per-run
// scratch file. An externally provided value (CI, package scripts) wins.
if (process.env.DEDALO_TS_STATE_PATH === undefined) {
	process.env.DEDALO_TS_STATE_PATH = join(scratchDir(), 'ts_state.json');
}

// Image-update channel isolation seam (C8 review F10/F11): the panel's request door,
// the image block and the claim CLI default to <private>/image_update — the
// INSTALLATION's channel, where a real pending request or a live host heartbeat would
// change a gate's verdict (and a gate could answer a real request). Every gate that takes
// the production default reads this run's own empty dir instead. Gate:
// test/unit/image_update_dir_seam_native.test.ts. An externally provided value wins.
// An EMPTY value is unset here too: the engine reads '' as unset, i.e. the private dir.
if (!process.env.DEDALO_IMAGE_UPDATE_DIR) {
	process.env.DEDALO_IMAGE_UPDATE_DIR = join(scratchDir(), 'image_update');
}

// Update run-journal isolation seam (C8 review B-F2): the update door's run lock
// (holdUpdateRunLock), the status check and the boot reconcile default to
// <private>/update/runs — the INSTALLATION's journals, where an open run would block a
// gate's update and a gate's own run would be written. Every gate that takes the
// production default reads this run's own empty dir instead. Gate:
// test/unit/update_runs_dir_seam_native.test.ts. An externally provided value wins.
if (!process.env.DEDALO_UPDATE_RUNS_DIR) {
	process.env.DEDALO_UPDATE_RUNS_DIR = join(scratchDir(), 'update_runs');
}

// S1-17 / DEC-18a — diffusion job-queue isolation seam: point every queue and
// scheduler that a test process spins up at a SCRATCH jobs table, so bun test
// and the live dev server's always-on scheduler stop claiming each other's
// jobs (the real mechanism behind the ledgered diffusion_server_control flake
// — live-scheduler interference, not parallel load). schema.ts enforces the
// dedalo_ts_test_ prefix. Same for the dd1758 activity-ledger seam (the jobs
// twin): tests that drive deleteDiffusionRecord/retryPendingDiffusion must
// read and write a SCRATCH activity table, never the REAL
// matrix_activity_diffusion — a test's stub engine could otherwise flip real
// pending rows to 'unpublished' without any actual delete, and ≥10 older real
// pending rows starve the probe rows (the ledgered retry-queue intermittent).
// diffusion_delete.ts enforces the same prefix.
//
// PRECEDENCE, made explicit (2026-08-25) because the two rules pull in
// opposite directions and the old "set only when undefined" silently picked
// one of them:
//  1. A SHARD ASSIGNMENT WINS OVER AN INHERITED VALUE. DEDALO_TEST_SHARD_ID
//     (exported by the shard runner) means several bun-test processes share
//     one Postgres — every shard MUST get its own pair of tables, so the
//     suffixed names are set UNCONDITIONALLY. Under the undefined-only rule a
//     shard id was a silent no-op the moment ANY value was inherited (a CI
//     export, a parent runner's own seam), and two shards then claimed each
//     other's jobs — exactly the flake this preload exists to kill. The
//     suffix keeps schema.ts's dedalo_ts_test_ prefix, so the production
//     refusal still holds.
//  2. An EXTERNAL VALUE WINS in the ABSENCE of a shard assignment: a CI or
//     package-script export names the table on purpose, and an unsharded run
//     has no reason to override it.
//  3. Otherwise, the fixed scratch defaults.
// A malformed shard id REFUSES loudly (throwing here aborts the whole run —
// the right failure for a runner bug) rather than falling through to shared
// tables and reintroducing the cross-claim silently.
const shardId = process.env.DEDALO_TEST_SHARD_ID;
if (shardId !== undefined) {
	if (!/^\d+$/.test(shardId)) {
		throw new Error(
			`test preload: DEDALO_TEST_SHARD_ID='${shardId}' is not a plain integer. Refusing to guess a diffusion-table suffix — a wrong guess means two shards claim each other's jobs.`,
		);
	}
	process.env.DIFFUSION_JOBS_TABLE = `dedalo_ts_test_diffusion_jobs__shard${shardId}`;
	process.env.DIFFUSION_ACTIVITY_TABLE = `dedalo_ts_test_activity_diffusion__shard${shardId}`;
} else {
	if (process.env.DIFFUSION_JOBS_TABLE === undefined) {
		process.env.DIFFUSION_JOBS_TABLE = 'dedalo_ts_test_diffusion_jobs';
	}
	if (process.env.DIFFUSION_ACTIVITY_TABLE === undefined) {
		process.env.DIFFUSION_ACTIVITY_TABLE = 'dedalo_ts_test_activity_diffusion';
	}
}

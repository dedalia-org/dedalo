/**
 * THE ISOLATION A DEVELOPER-ROUTE INSTALL RUN BY A TEST GIVES ITS SERVE CHECK.
 *
 * A developer install's last step (verify_dev_server — src/core/install/dev_serve.ts)
 * boots the REAL server once through `bun run dev`, from the install's own
 * written `.env` (DEDALO_PRIVATE_DIR = the scratch private dir), and inherits
 * every other key from the installer's environment — exactly as the
 * operator's shell would hand it. In a test that environment is the SUITE's,
 * so a gate that runs the real CLI must give the install's server what a
 * second server on this machine needs, or it collides with the suite (and a
 * developer's running `bun run dev`):
 *
 *  - its own unix socket (the default /tmp/dedalo_ts_<entity>.sock may be a
 *    running `bun run dev` here: the double-start guard would refuse the boot,
 *    and the install's own preflight refuses it first). The developer route
 *    WRITES SERVER_UNIX_SOCKET and the serve check reads the file, so the socket
 *    travels as the `--socket` ANSWER ({@link devServeSocketArgs}), never as an
 *    environment key: the .env would win. ONE per test process, so a resume
 *    hands the same answer the fresh run saved;
 *  - its own marked media root + export store: the suite's would be claimed by
 *    this server's boot sweep for ANOTHER database, and every later export
 *    gate refused as a foreign install;
 *  - its own marked processes dir; no diffusion scheduler, no GeoIP download;
 *  - DEDALO_TEST_DB_DISABLE=true: the scratch .env names the disposable
 *    scratch install database as THE application database, which the suite
 *    guard's rule 2 (src/config/suite_database.ts) would refuse — the same
 *    explicit opt-out install_tld_provenance_native gives its booted server,
 *    for the same disposable `<prefix><pid>` database. The installer process
 *    itself targets that database by its own --db-name already.
 *
 * Everything lives in a scratch dir of its own — OUTSIDE the install's private
 * dir, whose listing the install gates compare — removed when the test
 * RUN ends (./run_end.ts). Writes only the declared markers (the media helpers' doors).
 */

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { markExportArtifactsRoot, markMediaRoot } from './media_scratch_root.ts';
import { atRunEnd } from './run_end.ts';
import { runScratchDir, sweepDeadRunScratch } from './scratch_dir.ts';
import { markProcessesDir } from './test_media_root.ts';

/** The scratch dirs' prefix — short: macOS caps a unix socket path at 104 bytes. */
const DEV_SERVE_PREFIX = 'zzserve_';
/** Whether this process already removed the dirs of KILLED runs (once per process). */
let swept = false;

/**
 * A scratch dir of this process's, removed when the RUN ends — through the run-end
 * door (./run_end.ts), never `process.once('exit')`, which `bun test` never emits
 * (RCY-377: one `zzserve_*` was left per test process). Marked with its owner pid
 * (scratch_dir.ts runScratchDir): a KILLED run's dir is removed by the next
 * process's first call.
 */
function scratchDir(): string {
	// a KILLED run's dirs (marked, owner pid gone) — once per process
	if (!swept) {
		swept = true;
		sweepDeadRunScratch(DEV_SERVE_PREFIX);
	}
	const dir = runScratchDir(DEV_SERVE_PREFIX);
	atRunEnd('dev-serve scratch dir', () => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

let socket: string | null = null;

/** THIS process's install socket (see the header): one per process, never a running server's. */
export function devServeSocket(): string {
	socket ??= join(scratchDir(), 's.sock');
	return socket;
}

/** The `--socket` answer a developer-route install CLI run by a test passes (see the header). */
export function devServeSocketArgs(): string[] {
	return ['--socket', devServeSocket()];
}

/** The env a test hands a developer-route install CLI (see the header); one scratch dir per call. */
export function devServeIsolationEnv(): Record<string, string> {
	const dir = scratchDir();
	const media = markMediaRoot(join(dir, 'media'));
	markExportArtifactsRoot(`${media}.export_artifacts`);
	return {
		// What a `--socket`-less run boots on — the written .env wins over it (see the header).
		SERVER_UNIX_SOCKET: devServeSocket(),
		DEDALO_TEST_MEDIA_ROOT: media,
		DEDALO_MEDIA_PROCESSES_DIR: markProcessesDir(join(dir, 'processes')),
		DEDALO_DIFFUSION_SCHEDULER_ENABLED: 'false',
		DEDALO_GEOIP_ENABLED: 'false',
		DEDALO_TEST_DB_DISABLE: 'true',
	};
}

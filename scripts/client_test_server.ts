/**
 * THE CLIENT SUITE'S OWN SERVER — and the probe that proves which database it
 * is on (`bun run test:client`, scripts/client_test_runner.ts).
 *
 * THE HOLE THIS CLOSES. Every other tier writes test data through the suite's
 * OWN connection, so the marker guard (src/core/test_data/test_database_marker.ts)
 * sees each write and refuses on a database that does not say it is disposable.
 * The client suite is different in kind: a browser drives a LIVE SERVER, and
 * that server's database was whatever the developer's `bun run dev` happened to
 * be pointed at — the APPLICATION's, by default. The runner reseeded test3 into
 * it, provisioned a demo ontology into it, and then let ~125 browser suites
 * save, delete and duplicate records through it. On an install holding real
 * heritage records that is not a test tier, it is an accident waiting for a
 * distracted afternoon.
 *
 * THE MECHANISM, AND WHY THIS ONE. Three shapes were on the table:
 *   (a) the runner STARTS ITS OWN SERVER on the suite database and tears it down;
 *   (b) a `--db test` flag on `scripts/dev.ts`;
 *   (c) a second, documented env file the operator starts a server with.
 * (b) and (c) both leave the guarantee where it was — in a human remembering to
 * pass the flag, or to start the right server before typing the test command.
 * That is precisely the class of guarantee the marker replaced everywhere else,
 * and it fails the same way: silently, on the day someone is in a hurry. (a)
 * makes the safe thing the ONLY thing the command can do — the runner cannot be
 * run against the wrong server because it does not use anyone else's server.
 * It is also the honest shape for a gate: the run owns its server, so it owns
 * its cache state, its log, and its shutdown, and two runs cannot interfere.
 *
 * AND `--url` STILL EXISTS — verified, not trusted. Debugging a client suite
 * against a server you are watching is a real need, so the flag stays; what it
 * no longer does is skip the check. Any target, spawned or given, must answer
 * `/health` with the FINGERPRINT of the very marker row this process reads
 * (`test_database`, dev-mode-only, an opaque sha256 — never the database name).
 * A server on the application's database has no marker, answers no fingerprint,
 * and the run REFUSES before Chrome is launched. Limit, stated: the fingerprint
 * names the POSTGRES database only — which MariaDB a `--url` server reaches is
 * that server's own environment (`bun run test:client:server` arms it; a
 * hand-started `bun run dev` does not).
 *
 * The module is import-safe: nothing here touches `src/core/**` at import time
 * (that would freeze the connection at the application database before the
 * repoint below), so `test/unit/test_db_marker_tripwire.test.ts` can import the
 * probe and exercise it against a stub server.
 */

import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readEnv } from '../src/config/env.ts';
import { PLAIN_HTTP_DEV_LISTENER_ENV } from '../src/config/tcp_listener.ts';
import { verifiedPrivateDir } from '../test/helpers/private_tmp_dir.ts';
import { suiteMariadbEnvironment, suiteSocketPresent } from '../test/helpers/suite_mariadb_env.ts';
import { acquireSuiteRunLock } from '../test/helpers/suite_run_lock.ts';
import { applicationDatabaseName, testDatabaseName } from '../test/helpers/test_database.ts';
import { ensureTestMediaRoot } from '../test/helpers/test_media_root.ts';
import { suiteRagDatabaseName } from '../test/helpers/test_rag_database.ts';

const REPO_ROOT = join(import.meta.dir, '..');

// ---------------------------------------------------------------------------
// The suite database, and pointing THIS process at it.
// ---------------------------------------------------------------------------

/**
 * The database the client run must use — the same derivation the rest of the
 * suite uses (test/helpers/test_database.ts), never a second copy of the rule.
 * Refuses when it resolves to the application's: that is the one mistake this
 * whole file exists to make impossible.
 *
 * THE APPLICATION SIDE COMES FROM `applicationDatabaseName()` — the private
 * file, NEVER `readEnv('DB_NAME')`. Inside a `bun test` process the preload
 * has already rewritten `process.env.DB_NAME` to the suite database and
 * `readEnv` gives process env precedence, so a `readEnv`-based comparison is
 * VACUOUS (it compared `<suite>_test` against `<suite>` — neither is the app
 * DB) and FALSE-fires the moment `DEDALO_TEST_DATABASE` is explicit (both
 * sides then resolve to the same value). Measured 2026-08-25; the full trap
 * is written up on `applicationDatabaseName()` itself, and the anti-vacuity
 * probe lives in test/unit/test_db_marker_tripwire.test.ts rule 6.
 */
export function resolveSuiteDatabase(appDbOverride?: string): { suiteDb: string; appDb: string } {
	// `appDbOverride` EXISTS FOR THE ANTI-VACUITY PROBE and has no production caller.
	//
	// The app side is read from ../private/.env ON PURPOSE — readEnv would hand back the
	// SUITE database, because the preload rewrites DB_NAME (that is the very defect the
	// probe in test_db_marker_tripwire drives). But the hosted DB tier HAS NO
	// ../private/.env: scripts/ci/db_tier.sh composes its whole environment in-process,
	// so `applicationDatabaseName()` is undefined there by design, not by breakage, and
	// the probe had nothing to build a collision out of — it threw, and was the 15th red
	// gate of that tier.
	//
	// So the probe injects a name instead of the file supplying one. This cannot weaken
	// the guard: no caller that matters passes it, and the refusal below is unchanged.
	const appDb = appDbOverride ?? applicationDatabaseName() ?? '';
	const suiteDb = testDatabaseName();
	if (suiteDb === '' || suiteDb === appDb) {
		throw new Error(
			`REFUSING to run the client suite: the suite database name (${suiteDb || '<empty>'}) is not distinct from the application database (${appDb || '<unset>'}). Set DEDALO_TEST_DATABASE, then build it with 'bun run test:db:setup'.`,
		);
	}
	return { suiteDb, appDb };
}

/**
 * The suite database, HELD for this run (test/helpers/suite_run_lock.ts): what a drill or a runner
 * that writes to it calls, before anything else. A `test:db:setup` beside a drill that held nothing
 * swept the drill's media root and dropped its database (RDA-1632).
 */
export function claimSuiteDatabase(holder: string): string {
	const { suiteDb } = resolveSuiteDatabase();
	acquireSuiteRunLock(suiteDb, holder);
	return suiteDb;
}

/**
 * THE DIFFUSION DOMAIN THE CLIENT RUN PUBLISHES THROUGH — pinned, never inherited.
 *
 * `DEDALO_DIFFUSION_DOMAIN` is matched BY TERM against dd1190's children
 * (src/core/diffusion_bridge/diffusion_graph.ts resolveDomainTipo), so its value
 * only means something relative to one database's ontology. Inheriting the
 * installation's value (`mht` here) was harmless while the run drove the
 * developer's server on the APPLICATION database, where that term is a real
 * 75-node domain reaching section rsc170. On the SUITE database the same term
 * resolved to a truncated clone (`test5941`, three nodes, no table children):
 * the domain was FOUND, the section map came back EMPTY, `haveSectionDiffusion`
 * false for every section, `tool_diffusion` unavailable, and the inspector never
 * drew the opener — six mystery DOM assertions in `test_diffusion`. That clone
 * no longer carries an install's name (2026-08-22: every cloned diffusion_domain
 * term is now tipo-derived, `<tipo> domain` — the term IS the identifier
 * resolveDomainTipo matches on, so an install name in the generic TLD is a
 * collision by construction; gate: test_tld_ontology_gate), which removes the
 * collision but not the reason for the pin: the suite's diffusion answer must
 * not be a property of the developer's machine.
 *
 * `test` is the generic `test`-TLD domain (`test43`) that ships in
 * src/core/test_data/test_tld_ontology.json — repo-owned, materialized by
 * `bun run test:db:setup`, and reaching rsc170 through test5/test63/test16.
 */
export const SUITE_DIFFUSION_DOMAIN = 'test';

/**
 * Repoint THIS process (the runner) at the suite database, before anything
 * imports src/config/config.ts — which freezes the connection at import. Same
 * seam as test/preload/test_database.ts and scripts/test_db_setup.ts; `scripts/`
 * is outside the `process.env` ban (config_env_tripwire covers src/ and tools/),
 * and it has to be: this IS the place the process environment is composed.
 *
 * The session store moves too. The runner mints a session in its own process
 * and the spawned server must read that very row, while the developer's own
 * `bun run dev` sessions — issued against the APPLICATION database, where the
 * same section_id means a different user — must not be reachable from a server
 * on the suite database. A per-run store gives both.
 *
 * @returns the environment map the spawned server inherits.
 */
export function repointProcessToSuiteDatabase(suiteDb: string, sessionDbPath?: string): void {
	process.env.DB_NAME = suiteDb;
	process.env.DEDALO_DATABASE_CONN = suiteDb;
	// THE DIFFUSION DOMAIN MOVES WITH THE DATABASE TOO — see SUITE_DIFFUSION_DOMAIN.
	// It is set HERE and not only in the spawned server's map because this process
	// asserts the domain resolves before Chrome launches (client_test_runner.ts
	// assertSuiteDiffusionSurface), and it must read the same value the server will.
	process.env.DEDALO_DIFFUSION_DOMAIN = SUITE_DIFFUSION_DOMAIN;
	// THE MEDIA ROOT MOVES WITH THE DATABASE. The client suite uploads files,
	// deletes records that carry media and regenerates derivatives — through a
	// LIVE SERVER, so none of it passes this process's guards. Setting
	// DEDALO_TEST_MEDIA_ROOT here (and in the spawned server's environment below)
	// both repoints the root and ARMS the `.dedalo_test_media` refusal, so the run
	// writes into its own tree or into none at all.
	// The suite database NAME is passed explicitly: the tree is keyed by it, and the
	// default derivation (`<DB_NAME>_test`) has just been invalidated two lines up.
	process.env.DEDALO_TEST_MEDIA_ROOT = ensureTestMediaRoot(suiteDb);
	// AND THE VECTOR DATABASE — the third surface of the one fixture
	// (test/helpers/test_rag_database.ts). Without it the spawned server's
	// `ragSql` resolved to the INSTALLATION's semantic index: semantic search and
	// identify answered with an install's vectors naming another corpus's
	// section_ids, and any vector write door ran unarmed. `<suite db>_rag` is the
	// database `test:db:setup` builds and marks beside this suite database, so
	// each lane (DEDALO_TEST_DATABASE) gets its own; the key also arms the
	// `dedalo_test_rag_marker` refusal. Same derivation as test/preload/rag_db.ts.
	process.env.DEDALO_TEST_RAG_DB_NAME = suiteRagDatabaseName(suiteDb);
	// AND THE DIFFUSION MARIADB — the fourth surface (PUB-05). Unset, the spawned
	// server resolved DEDALO_DIFFUSION_DB_* from ../private/.env: rendering
	// tool_diffusion probed the test TLD's target database on the INSTALLATION's
	// server with the developer's credentials (measured 2026-12-12). The lane's
	// suite socket, the suite user, host and port BLANK (no TCP fallback named in
	// the private file) — the same composition test/preload/suite_mariadb.ts arms
	// every `bun test` with. Arming alone is not enough (an absent socket falls back
	// to TCP localhost:3306): startClientTestServer starts the lane server first.
	Object.assign(process.env, suiteMariadbEnvironment(suiteDb));
	// Only when the run owns its server. Against an EXTERNAL --url server the
	// runner must mint into the store that server reads — its default one.
	if (sessionDbPath !== undefined) process.env.DEDALO_SESSION_DB_PATH = sessionDbPath;
}

/**
 * EVERY STATEFUL SURFACE, SCOPED TO THE RUN. The database is the one that
 * matters most, but it is not the only shared thing a second server would grab:
 * these are the same seams `scripts/ci/client_gate.sh` was written to scope by
 * hand (engineering/CI.md, "CI seam environment"), folded in here so the
 * scoping travels with the runner instead of with one wrapper script that a
 * developer running the command directly never used.
 */
export function suiteServerEnvironment(options: {
	suiteDb: string;
	port: number;
	socketPath: string;
	sessionDbPath: string;
	stateFilePath: string;
	/** The run's own image-update channel dir (DEDALO_IMAGE_UPDATE_DIR). */
	imageUpdateDir: string;
	/** The run's own update run-journal dir (DEDALO_UPDATE_RUNS_DIR). */
	updateRunsDir: string;
	/**
	 * Keys a run PINS on its server instead of borrowing them from the machine
	 * (process env wins over ../private/.env in readEnv). They ADD to the
	 * environment, never override a key this function sets itself (its repoint
	 * to the suite database, the run's own paths): such a key is refused, so no
	 * caller can aim the server elsewhere.
	 */
	pinnedEnv?: Readonly<Record<string, string>>;
}): Record<string, string> {
	repointProcessToSuiteDatabase(options.suiteDb, options.sessionDbPath);
	const owned: Record<string, string> = {
		DB_NAME: options.suiteDb,
		DEDALO_DATABASE_CONN: options.suiteDb,
		DEDALO_TEST_DATABASE: options.suiteDb,
		DEDALO_SESSION_DB_PATH: options.sessionDbPath,
		// The run's OWN media tree — never the installation's (see
		// repointProcessToSuiteDatabase; `repoint…` above has already created and
		// marked it, so the spawned server inherits a root that exists).
		DEDALO_TEST_MEDIA_ROOT: process.env.DEDALO_TEST_MEDIA_ROOT as string,
		// The run's OWN vector database (see repointProcessToSuiteDatabase).
		DEDALO_TEST_RAG_DB_NAME: process.env.DEDALO_TEST_RAG_DB_NAME as string,
		// The lane's OWN MariaDB (see repointProcessToSuiteDatabase) — owned, so no
		// pinnedEnv can aim the server at another one.
		...suiteMariadbEnvironment(options.suiteDb),
		SERVER_TCP_PORT: String(options.port),
		// PLAIN HTTP, whatever ../private/.env says: the runner's origin is
		// `http://localhost:<port>` and a developer-route install keeps a TLS pair
		// there the spawned server would otherwise inherit.
		...PLAIN_HTTP_DEV_LISTENER_ENV,
		// Never the developer's socket: the running `bun run dev` owns that one and
		// the server refuses to steal it (and rightly so).
		SERVER_UNIX_SOCKET: options.socketPath,
		// Never flip the real maintenance state (media protection mode lives here).
		DEDALO_TS_STATE_PATH: options.stateFilePath,
		// Never the installation's image-update channel (a real pending request or the
		// host updater's heartbeat) nor its update run journals (an open run blocks the
		// update door; a run started from the page would be journalled beside real ones).
		DEDALO_IMAGE_UPDATE_DIR: options.imageUpdateDir,
		DEDALO_UPDATE_RUNS_DIR: options.updateRunsDir,
		// Never let this server's scheduler claim live diffusion jobs. The prefix
		// `dedalo_ts_test_` is schema-enforced.
		DIFFUSION_JOBS_TABLE: readEnv('DIFFUSION_JOBS_TABLE') ?? 'dedalo_ts_test_client_diffusion_jobs',
		DIFFUSION_ACTIVITY_TABLE:
			readEnv('DIFFUSION_ACTIVITY_TABLE') ?? 'dedalo_ts_test_client_activity_diffusion',
		// Never the installation's domain — it names a node that does not exist on
		// this database (see SUITE_DIFFUSION_DOMAIN). Explicit, though the repoint
		// above already put it in the inherited environment.
		DEDALO_DIFFUSION_DOMAIN: SUITE_DIFFUSION_DOMAIN,
		// Never the installation's publication hosts. The reconcile scheduler and the
		// media-copy worker are gated by this key so an ephemeral/smoke instance cannot
		// drive a public host; a suite server is exactly that. Left on, a crawl run
		// rewrote the checkout's `publication_hosts_runtime.json` (beside the real
		// registry) with a failed round against the installation's hosts, and retried
		// the unreachable agent every MEDIA_COPY_PERIOD_MS for the whole run.
		DEDALO_RECONCILE_SCHEDULER_ENABLED: 'false',
		// The client suite exercises the developer surfaces, and the fingerprint
		// on /health is dev-mode-only by design.
		DEDALO_DEV_MODE: 'true',
	};
	const pinned = options.pinnedEnv ?? {};
	const overriding = Object.keys(pinned).filter((key) => key in owned);
	if (overriding.length > 0) {
		throw new Error(
			`pinnedEnv may not override the suite server's own keys: ${overriding.join(', ')}`,
		);
	}
	return { ...(process.env as Record<string, string>), ...pinned, ...owned };
}

/** Per-run, per-pid paths for the things a second server must not share. */
export function suiteServerPaths(pid: number = process.pid): {
	socketPath: string;
	sessionDbPath: string;
	stateFilePath: string;
	imageUpdateDir: string;
	updateRunsDir: string;
} {
	// A FIXED name on purpose: the runner and the server it spawns derive these
	// paths independently (pid-keyed), so the directory is a rendezvous, not a
	// scratch. A fixed name in a shared temp dir is squattable, so it is VERIFIED
	// rather than trusted (private_tmp_dir.ts) — anything else is refused before a
	// socket or session store lands in it (predictable_tmp_tripwire names this exemption).
	const dir = verifiedPrivateDir(join(tmpdir(), 'dedalo_client_test'), 'client suite');
	return {
		socketPath: join(dir, `server_${pid}.sock`),
		sessionDbPath: join(dir, `sessions_${pid}.sqlite`),
		stateFilePath: join(dir, `ts_state_${pid}.json`),
		imageUpdateDir: join(dir, `image_update_${pid}`),
		updateRunsDir: join(dir, `update_runs_${pid}`),
	};
}

/**
 * THE LANE'S MARIADB SERVER, UP — or a refusal. Arming the environment
 * (suiteMariadbEnvironment) names the lane's socket; Bun's `mariadb` adapter handed
 * a socket that does not exist connects to TCP `localhost:3306` instead — on a
 * developer machine, the installation's server. So a suite server is spawned only
 * once the lane's server answers on that socket (install once, start, provision,
 * self-check — test/helpers/suite_mariadb.ts, the same door every MariaDB gate
 * acquires through). Machine without `mariadbd` / `mariadb-install-db` / `mariadb`:
 * RED, never a server left to fall back (AGENTS.md "Suite MariaDB (PUB-05)").
 *
 * The heavy helper is imported HERE, lazily: it reaches src/config and the pool
 * module, and this module must stay import-safe (see the header).
 *
 * @returns the lane's socket path (a unix socket on return).
 */
export async function ensureSuiteServerMariadb(suiteDb: string): Promise<string> {
	let socket: string;
	try {
		const { ensureSuiteMariadb } = await import('../test/helpers/suite_mariadb.ts');
		({ socket } = await ensureSuiteMariadb({ suiteDb }));
	} catch (error) {
		throw new Error(
			`REFUSING to start a suite server on '${suiteDb}': its own MariaDB (the lane server under ../private/test_mariadb/${suiteDb}) could not be started — ${error instanceof Error ? error.message : String(error)}. A suite server never reaches another MariaDB; install mariadb (macOS: brew install mariadb) or read the lane's error.log.`,
		);
	}
	if (
		!suiteSocketPresent(suiteDb) ||
		socket !== suiteMariadbEnvironment(suiteDb).DEDALO_DIFFUSION_DB_SOCKET
	) {
		throw new Error(
			`REFUSING to start a suite server on '${suiteDb}': the lane's MariaDB socket '${socket}' is not a live unix socket after start — the server would fall back to TCP localhost:3306.`,
		);
	}
	return socket;
}

// ---------------------------------------------------------------------------
// THE PROBE — which database is that server on?
// ---------------------------------------------------------------------------

/** What `/health` told us. `fingerprint === null` ⇒ NOT a marked test database. */
export interface ServedDatabaseIdentity {
	status: number;
	fingerprint: string | null;
	entity: string | null;
}

/** The origin of a runner page URL (`http://host:port`). */
export function originOf(url: string): string {
	return new URL(url).origin;
}

/**
 * Ask a running server which database it is on. Pure fetch + parse: no engine
 * import, so a unit test can point it at a stub.
 */
export async function probeServedDatabase(
	origin: string,
	timeoutMs = 5000,
): Promise<ServedDatabaseIdentity> {
	const response = await fetch(`${origin}/health`, {
		signal: AbortSignal.timeout(timeoutMs),
	});
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		body = {};
	}
	const payload = (body ?? {}) as { test_database?: unknown; entity?: unknown };
	return {
		status: response.status,
		fingerprint: typeof payload.test_database === 'string' ? payload.test_database : null,
		entity: typeof payload.entity === 'string' ? payload.entity : null,
	};
}

/**
 * THE REFUSAL. `served` must carry the fingerprint of the marker row this
 * process reads. Anything else — no fingerprint at all (a server on a database
 * with no marker, i.e. an application database), or a DIFFERENT one (a server
 * on someone else's test database, or on one rebuilt since) — throws.
 *
 * Split out of the runner and exported so it is unit-testable in both
 * directions; a probe nobody can prove refuses is not a guard.
 */
export function assertServedDatabase(options: {
	origin: string;
	expected: string;
	served: ServedDatabaseIdentity;
}): void {
	const { origin, expected, served } = options;
	if (served.fingerprint === null) {
		throw new Error(
			`REFUSING to run the client suite against ${origin}: that server does not identify itself as running on this checkout's TEST database. Either it is on the APPLICATION database (no test-database marker row — the client suite must never write there) or it was started without DEDALO_DEV_MODE=true. Run 'bun run test:client' with no --url and the runner starts its own server on the suite database.`,
		);
	}
	if (served.fingerprint !== expected) {
		throw new Error(
			`REFUSING to run the client suite against ${origin}: that server is on a DIFFERENT test database than this process (server ${served.fingerprint.slice(0, 12)}…, expected ${expected.slice(0, 12)}…). A second checkout, a colleague's suite database, or one rebuilt by 'bun run test:db:setup' since that server booted — restart the server, or drop --url and let the runner start its own.`,
		);
	}
}

/**
 * The fingerprint of the marker row THIS process can read. Asserts the marker
 * first, so the runner's own writes (the test3 reseed, the map-of-grapes
 * fixture) are refused by the same door every other test-data writer uses.
 */
export async function localSuiteFingerprint(): Promise<string> {
	const { assertTestDatabase, testDatabaseFingerprint } = await import(
		'../src/core/test_data/test_database_marker.ts'
	);
	await assertTestDatabase('client_test_runner');
	const fingerprint = await testDatabaseFingerprint();
	if (fingerprint === null) {
		// Unreachable via assertTestDatabase, kept because "unreachable" is a claim.
		throw new Error('the suite database carries a marker but produced no fingerprint');
	}
	return fingerprint;
}

// ---------------------------------------------------------------------------
// Lifecycle — start the run's own server, wait for it, stop it.
// ---------------------------------------------------------------------------

/** A port nothing is listening on, starting at `preferred`. */
export async function findFreePort(preferred: number, attempts = 50): Promise<number> {
	for (let port = preferred; port < preferred + attempts; port++) {
		try {
			const probe = Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {} } });
			probe.stop(true);
			return port;
		} catch {
			// in use — try the next
		}
	}
	throw new Error(`no free TCP port in [${preferred}, ${preferred + attempts})`);
}

/**
 * Kill `child` when THIS process exits, whatever path it exits by
 * (process.exit included — the 'exit' event runs synchronously, and kill is a
 * synchronous signal). A Bun.spawn child is not killed with its parent: without
 * this, every early process.exit in a suite runner leaked its own server
 * (C11 leftover: the client runner's timeout). Returns the release (stop()
 * removes the hook once it has stopped the child itself).
 * Gate: test/unit/client_runner_lifecycle.test.ts.
 */
export function killChildOnExit(
	child: {
		readonly exitCode: number | null;
		kill(): void;
	},
	/** Synchronous removal of the child's scratch (stop() cannot run here). */
	removeScratch?: () => void,
): () => void {
	const onExit = (): void => {
		if (child.exitCode === null) {
			try {
				child.kill();
			} catch {
				// already gone
			}
		}
		try {
			removeScratch?.();
		} catch {
			// best effort: the process is leaving
		}
	};
	process.on('exit', onExit);
	return () => {
		process.off('exit', onExit);
	};
}

/**
 * Puppeteer's launch defaults install ITS OWN SIGINT/SIGTERM/SIGHUP handlers:
 * kill Chrome, then process.exit at once — registered after the runner's, they
 * ended the process at the runner's first `await`, so its signal sweep (the
 * fixtures, the browser, its own server) never ran. A suite runner launches
 * with these, and owns its signals (armSignalSweep).
 * Gate: test/unit/client_runner_lifecycle.test.ts.
 */
export const SUITE_BROWSER_SIGNALS = Object.freeze({
	handleSIGINT: false,
	handleSIGTERM: false,
	handleSIGHUP: false,
});

/** The exit status a signal ends a runner with (128 + its number). */
const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;

/**
 * The runner's ONE signal path: on SIGINT/SIGTERM/SIGHUP, run `sweep` to its
 * end (once — a second signal while it runs is ignored), then exit with the
 * signal's status. `signalling()` tells the run's own `finally` that the sweep
 * owns the ending (it must not race it: repeat the sweeps, start a reseed the
 * exit would cut off, or exit 1 over the signal).
 * Gate: test/unit/client_runner_lifecycle.test.ts.
 */
export function armSignalSweep(sweep: (signal: keyof typeof SIGNAL_EXIT_CODES) => Promise<void>): {
	signalling: () => boolean;
} {
	let active = false;
	for (const signal of Object.keys(SIGNAL_EXIT_CODES) as (keyof typeof SIGNAL_EXIT_CODES)[]) {
		process.on(signal, () => {
			if (active) return;
			active = true;
			void (async () => {
				try {
					await sweep(signal);
				} finally {
					process.exit(SIGNAL_EXIT_CODES[signal]);
				}
			})();
		});
	}
	return { signalling: () => active };
}

export interface ClientTestServer {
	origin: string;
	/** Stop the server and wait for it to exit. */
	stop: () => Promise<void>;
}

/**
 * Start a server on the suite database and wait until `/health` answers with
 * the expected fingerprint. Its stdout/stderr are inherited, so a boot failure
 * is read where it happened instead of vanishing into a pipe.
 */
export async function startClientTestServer(options: {
	suiteDb: string;
	expectedFingerprint: string;
	port: number;
	bootTimeoutMs?: number;
	log?: (message: string) => void;
	/**
	 * Keys a run PINS on its server instead of borrowing them from the machine
	 * (test:tools:phone's AI capability, PHONE_RUN_ENV) — see
	 * suiteServerEnvironment's `pinnedEnv`.
	 */
	pinnedEnv?: Readonly<Record<string, string>>;
}): Promise<ClientTestServer> {
	const log = options.log ?? (() => {});
	const { socketPath, sessionDbPath, stateFilePath, imageUpdateDir, updateRunsDir } =
		suiteServerPaths();
	const env = suiteServerEnvironment({
		suiteDb: options.suiteDb,
		port: options.port,
		socketPath,
		sessionDbPath,
		stateFilePath,
		imageUpdateDir,
		updateRunsDir,
		...(options.pinnedEnv === undefined ? {} : { pinnedEnv: options.pinnedEnv }),
	});
	// The lane's MariaDB answers BEFORE the server exists (see ensureSuiteServerMariadb).
	const mariadbSocket = await ensureSuiteServerMariadb(options.suiteDb);
	log(
		`Suite MariaDB for '${options.suiteDb}' answering on ${mariadbSocket} — the installation's MariaDB is never reached.`,
	);
	log(
		`Starting the run's OWN server on '${options.suiteDb}' (port ${options.port}, socket ${socketPath}) — the application database is never served.`,
	);
	const child = Bun.spawn(['bun', 'run', 'src/server.ts'], {
		cwd: REPO_ROOT,
		env,
		stdio: ['ignore', 'inherit', 'inherit'],
	});
	// A Bun.spawn child OUTLIVES its parent: a runner that leaves through
	// process.exit (a timeout, a refused login, a signal handler) without
	// reaching stop() orphaned a server holding the port and the suite database.
	// Per-run scratch: the server unlinks its own socket on shutdown, the
	// session store is ours to remove (it holds this run's session rows) — by
	// stop(), and by the exit hook when the runner leaves without stop().
	const removeScratch = (): void => {
		for (const path of [
			sessionDbPath,
			`${sessionDbPath}-wal`,
			`${sessionDbPath}-shm`,
			stateFilePath,
		]) {
			rmSync(path, { force: true });
		}
		for (const dir of [imageUpdateDir, updateRunsDir])
			rmSync(dir, { recursive: true, force: true });
	};
	const releaseExitHook = killChildOnExit(child, removeScratch);

	const origin = `http://localhost:${options.port}`;
	const stop = async (): Promise<void> => {
		releaseExitHook();
		if (!child.killed) child.kill();
		await child.exited;
		removeScratch();
	};

	const deadline = performance.now() + (options.bootTimeoutMs ?? 60_000);
	let lastError = 'no response yet';
	while (performance.now() < deadline) {
		if (child.exitCode !== null) {
			throw new Error(
				`the client-test server exited during boot (code ${child.exitCode}) — see its output above.`,
			);
		}
		try {
			const served = await probeServedDatabase(origin, 2000);
			// A booting server may answer 503 (db not ready yet) — keep waiting;
			// only a 200 with an identity is an answer.
			if (served.status === 200) {
				assertServedDatabase({ origin, expected: options.expectedFingerprint, served });
				log(`Server ready on ${origin} — database verified by marker fingerprint.`);
				return { origin, stop };
			}
			lastError = `/health answered ${served.status}`;
		} catch (error) {
			if (error instanceof Error && error.message.startsWith('REFUSING')) {
				await stop();
				throw error;
			}
			lastError = error instanceof Error ? error.message : String(error);
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	await stop();
	throw new Error(`the client-test server did not become healthy in time (${lastError}).`);
}

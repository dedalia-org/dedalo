/**
 * TRIPWIRE — the restart supervisor contract, and the not-installed exit no supervisor
 * may restart.
 *
 * PLANNED RESTART (exit 75). A code update or a code restore (src/core/update/
 * code_update.ts, code_restore.ts) swaps the tree and then EXITS the server on purpose:
 * `config` and the module graph are read once at import, so only a fresh process runs
 * the new code. That is only half a mechanism — something must bring the process back.
 * (Until 2026-10-12 the browser install wizard's persist_config was the other
 * requester; it is gone — WC-2026-10-12-install-surface-removed.) This was once
 * hypothetical-proof: restart.ts justified its exit by naming a `start:supervised` loop
 * that WAS NEVER WRITTEN, and every dev on `bun run dev` got a dead server.
 *
 * REFUSED BOOT (exit 78, NOT_INSTALLED_EXIT_CODE, src/config/install_state.ts). A box
 * that is not installed refuses to start; restarting it only re-reads the same missing
 * configuration and fills the journal. Every systemd unit and dev supervisor this repo
 * ships must STOP on it (a container cannot: Docker has no per-exit-code restart policy,
 * so the compose engine restarts with backoff — engineering/PRODUCTION.md §7.1).
 *
 * So the contract is mechanical, not prose:
 *   1. the supervised run scripts EXIST in package.json, and
 *   2. they respawn on exactly RESTART_EXIT_CODE — the one the server actually exits
 *      with — and on nothing else (^C exits 0 and must QUIT, a crash must NOT hot-loop,
 *      a refusal (78) must stop) — the inline loops are EXECUTED against a stub server;
 *   3. the systemd units do not count the planned exit as a failure, and carry
 *      RestartPreventExitStatus=78 (never SuccessExitStatus=78), and the watchdog does
 *      not restart a unit that failed with 78 (driven below);
 *   4. the systemd unit CREATES the socket directory (RuntimeDirectory), and every
 *      shipped consumer of the socket agrees on one canonical /run/dedalo path — a
 *      fresh-install 502 traced to a missing /run/dedalo and a /tmp-vs-/run drift.
 */

import { describe, expect, test } from 'bun:test';
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NOT_INSTALLED_EXIT_CODE } from '../../src/config/install_state.ts';
import { buildHealthPayload } from '../../src/core/api/health_payload.ts';
import {
	certificatePaths,
	siteInputOf,
	siteText,
} from '../../src/core/install/host/production/web.ts';
import { backendOf } from '../../src/core/install/host/production/web_backend.ts';
import {
	dropinStamp,
	renderTemplate,
	serverDropin,
	watchdogDropin,
} from '../../src/core/install/host/systemd/render.ts';
import { renderApacheBackend } from '../../src/core/install/host/web/apache_backend.ts';
import { DEFAULT_BODY_CAPS } from '../../src/core/install/host/web/body_limits.ts';
import { bootMarkerPath, writeBootMarker } from '../../src/core/update/boot_marker.ts';
import type {
	BootSchemaStateName,
	DataVersionStateName,
} from '../../src/core/update/boot_state.ts';
import { RESTART_EXIT_CODE } from '../../src/core/update/restart.ts';
import {
	HOST_VARIANTS,
	mergedUnit,
	productionPlanCtx,
	REPO_ROOT,
} from '../helpers/install_host_scratch.ts';
import {
	expectOldOrNewSet,
	failNth,
	killAfter,
	ShellDrill,
	signalAfter,
	snapshotSet,
} from '../helpers/shell_drill.ts';

/**
 * The site file the PRODUCTION INSTALLER writes for an instance `site1` — the
 * multi-instance vhost an operator once copied from the manual is now RENDERED
 * (src/core/install/host/web/), so the rendered text is what these route gates
 * hold, by the same label the manual samples are held by.
 */
const INSTALLER_SITE_NGINX = 'installer site (nginx, instance site1)';
const INSTALLER_SITE_APACHE = 'installer site (apache, instance site1)';
const INSTALLER_BACKEND_APACHE = 'installer backend (apache, instance site1)';
function installerCtx(web: 'nginx' | 'apache') {
	const variant = HOST_VARIANTS.find((v) => v.web === web && v.tls === 'letsencrypt');
	if (variant === undefined) throw new Error(`no ${web} host variant`);
	return productionPlanCtx(variant, REPO_ROOT, {
		instance: 'site1',
		server_name: 'site1.example.org',
	});
}
function installerSite(web: 'nginx' | 'apache'): string {
	const ctx = installerCtx(web);
	return siteText(ctx, certificatePaths(ctx));
}
/** The instance's own backend the installer writes beside its Apache site (owner ruling E4). */
function installerBackend(): string {
	const ctx = installerCtx('apache');
	return renderApacheBackend(siteInputOf(ctx, certificatePaths(ctx)), backendOf(ctx));
}
const RENDERED_SITES: ReadonlyMap<string, () => string> = new Map([
	[INSTALLER_SITE_NGINX, () => installerSite('nginx')],
	[INSTALLER_SITE_APACHE, () => installerSite('apache')],
	[INSTALLER_BACKEND_APACHE, installerBackend],
]);

/**
 * APACHE IS TWO HOPS (owner ruling E4): the host vhost reads no file of the instance and
 * proxies EVERYTHING to the instance's own backend on 127.0.0.1:<port>; that backend's WORK
 * vhost (its first, the default) routes each engine path to the socket. So a route reaches
 * the engine iff hop 1 forwards it whole and hop 2 routes it. Each pair: [host, backend, socket].
 */
const APACHE_TWO_HOP: ReadonlyArray<readonly [string, string, string]> = [
	['deploy/apache.conf', 'deploy/apache-backend.conf', '/run/dedalo/dedalo_ts.sock'],
	[INSTALLER_SITE_APACHE, INSTALLER_BACKEND_APACHE, '/run/dedalo-site1/dedalo_ts.sock'],
];

/** Live (non-comment) lines, trimmed. */
function liveLines(text: string): string[] {
	return text
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line !== '' && !line.startsWith('#'));
}

/**
 * Hop 1: the host forwards every path to the backend — its ONE proxy rule is `ProxyPass /`
 * to a loopback port (no exclusion `!`, no second rule), and the backend's work vhost (the
 * first) is on that very port, as is its one Listen.
 */
function frontHopProblems(host: string, backend: string): string[] {
	const out: string[] = [];
	const rules = liveLines(host).filter((line) => /^ProxyPass(Match)?\s/.test(line));
	// Worker parameters (`key=value`, e.g. the RCZ-155 `connectiontimeout=5 timeout=300`) may
	// follow the URL; the port is still read from the URL alone.
	const port = /^ProxyPass \/ http:\/\/127\.0\.0\.1:(\d+)\/(?:\s+[a-z]+=[^\s=]+)*$/.exec(
		rules[0] ?? '',
	)?.[1];
	if (rules.length !== 1 || port === undefined)
		out.push(`the host does not forward every path to a loopback backend: ${rules.join(' | ')}`);
	const lines = liveLines(backend);
	const listens = lines.filter((line) => line.startsWith('Listen '));
	if (listens.length !== 1 || listens[0] !== `Listen 127.0.0.1:${port}`)
		out.push(`the backend does not listen on the host's port ${port}: ${listens.join(' | ')}`);
	const first = lines.find((line) => line.startsWith('<VirtualHost '));
	if (first !== `<VirtualHost 127.0.0.1:${port}>`)
		out.push(`the backend's work vhost is not on the host's port ${port}: ${first}`);
	return out;
}

/** Hop 2's scope: the backend's WORK vhost (its first) — a route in another vhost serves no one. */
function workVhost(backend: string): string {
	const start = backend.indexOf('<VirtualHost ');
	const end = backend.indexOf('</VirtualHost>', start);
	return start < 0 || end < 0 ? '' : backend.slice(start, end);
}

const pkg = (await Bun.file(new URL('../../package.json', import.meta.url)).json()) as {
	scripts: Record<string, string>;
};

/**
 * THE SERVER'S UNIT on every host: the manual install's file, and what systemd applies where the
 * installer ran — its template plus the instance's drop-ins, per OS (RDA-1548: only the first was read).
 */
function serverUnits(): (readonly [string, Map<string, string[]>])[] {
	const manual = readFileSync(join(REPO_ROOT, 'deploy/dedalo-ts.service'), 'utf8');
	const installed = HOST_VARIANTS.map((variant) => {
		const ctx = productionPlanCtx(variant, REPO_ROOT, { instance: 'site1' });
		const dropin = serverDropin(ctx.paths, ctx.answers, 'stamp', DEFAULT_BODY_CAPS);
		const template = renderTemplate('dedalo-ts@.service', ctx.row, REPO_ROOT);
		return [`installer (${ctx.row.id})`, mergedUnit(template, [dropin])] as const;
	});
	expect(installed.length).toBeGreaterThan(1);
	return [['deploy/dedalo-ts.service', mergedUnit(manual, [])], ...installed];
}

/** The run scripts that must survive a planned restart (code update) unattended. */
const SUPERVISED_SCRIPTS = ['start:supervised', 'dev'];

describe('restart supervisor contract', () => {
	test('RESTART_EXIT_CODE is a real, non-zero, non-signal exit code', () => {
		// 0 would collide with a graceful shutdown; >125 collides with the shell's
		// signal/not-found encodings.
		expect(RESTART_EXIT_CODE).toBeGreaterThan(0);
		expect(RESTART_EXIT_CODE).toBeLessThan(126);
	});

	test('the server exits with RESTART_EXIT_CODE (not a bare 0) to ask for a restart', async () => {
		const src = await Bun.file(new URL('../../src/core/update/restart.ts', import.meta.url)).text();
		expect(src).toContain('process.exit(RESTART_EXIT_CODE)');
		// A literal exit(0) here would silently re-break the supervisor loops:
		// they cannot distinguish it from an operator ^C.
		expect(src).not.toContain('process.exit(0)');
	});

	for (const name of SUPERVISED_SCRIPTS) {
		test(`package.json '${name}' exists and respawns on exactly ${RESTART_EXIT_CODE}`, async () => {
			const script = pkg.scripts[name];
			// The failure this whole file exists to prevent: the code names a
			// supervisor script that nobody ever wrote.
			expect(script).toBeString();

			// A supervisor may be written two ways, and BOTH must satisfy the same contract:
			//
			//   (a) INLINE in package.json — a shell `while` loop (start:supervised);
			//   (b) DELEGATED to a TS file — `bun run scripts/<x>.ts` (dev, which also runs the
			//       CSS watcher, so it outgrew a one-line shell script).
			//
			// Resolve (b) to the file that actually holds the loop, then apply the SAME two
			// assertions to whichever source really implements it. Checking only the
			// package.json string would let a delegated supervisor drop the contract silently.
			const delegated = /bun run (scripts\/[\w./-]+\.ts)/.exec(script ?? '');
			const source =
				delegated?.[1] === undefined
					? (script as string)
					: await Bun.file(new URL(`../../${delegated[1]}`, import.meta.url)).text();

			// It must key on the SAME code the server exits with — not a stale copy. A TS
			// supervisor proves that by IMPORTING the constant; a shell one has no imports, so
			// it may only spell the number.
			if (delegated?.[1] === undefined) {
				expect(source).toContain(String(RESTART_EXIT_CODE));
				// ...and it must propagate any OTHER code instead of looping on it, so
				// ^C (exit 0) quits and a crash stops rather than spinning.
				expect(source).toContain('exit $code');
			} else {
				expect(source).toContain('RESTART_EXIT_CODE');
				expect(source).toContain('update/restart.ts');
				// Same rule, TS spelling: anything that is NOT the restart code is propagated.
				expect(source).toContain('code !== RESTART_EXIT_CODE');
				expect(source).toContain('process.exit(code)');
			}
		});
	}

	test('NOT_INSTALLED_EXIT_CODE is distinct from success, a crash and the restart code', () => {
		expect(NOT_INSTALLED_EXIT_CODE).toBe(78); // EX_CONFIG
		expect([0, 1, RESTART_EXIT_CODE]).not.toContain(NOT_INSTALLED_EXIT_CODE);
	});

	// The inline loops, EXECUTED: `bun` on PATH is a stub that logs each launch and exits
	// with the next code of a scripted sequence. A loop that respawned on 78 would launch
	// again (and, with the sequence exhausted, spin) — the cap below turns that into red.
	for (const name of ['start:supervised', 'dev:server']) {
		test(`package.json '${name}' respawns on ${RESTART_EXIT_CODE} and STOPS on ${NOT_INSTALLED_EXIT_CODE} (executed)`, () => {
			const script = pkg.scripts[name];
			expect(script).toBeString();
			const dir = mkdtempSync(join(tmpdir(), 'dedalo_zzi_supervisor_'));
			try {
				const log = join(dir, 'launches');
				const codes = join(dir, 'codes');
				writeFileSync(
					join(dir, 'bun'),
					[
						'#!/usr/bin/env bash',
						`echo launch >> "${log}"`,
						`n=$(wc -l < "${log}" | tr -d ' ')`,
						'[ "$n" -gt 5 ] && exit 99',
						`code=$(sed -n "\${n}p" "${codes}")`,
						'exit "${code:-99}"',
						'',
					].join('\n'),
				);
				chmodSync(join(dir, 'bun'), 0o755);
				const run = (sequence: number[]): { exitCode: number | null; launches: number } => {
					rmSync(log, { force: true });
					writeFileSync(codes, `${sequence.join('\n')}\n`);
					const proc = Bun.spawnSync(['bash', '-c', script as string], {
						env: { PATH: `${dir}:${Bun.env.PATH ?? ''}` },
						stdout: 'pipe',
						stderr: 'pipe',
					});
					const launches = existsSync(log)
						? readFileSync(log, 'utf8').trim().split('\n').length
						: 0;
					return { exitCode: proc.exitCode, launches };
				};
				expect(run([NOT_INSTALLED_EXIT_CODE])).toEqual({
					exitCode: NOT_INSTALLED_EXIT_CODE,
					launches: 1,
				});
				expect(run([RESTART_EXIT_CODE, NOT_INSTALLED_EXIT_CODE])).toEqual({
					exitCode: NOT_INSTALLED_EXIT_CODE,
					launches: 2,
				});
				expect(run([RESTART_EXIT_CODE, 0])).toEqual({ exitCode: 0, launches: 2 });
				expect(run([1])).toEqual({ exitCode: 1, launches: 1 });
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}

	test('the TS supervisor (scripts/dev.ts) propagates every non-restart code, 78 included', async () => {
		const source = await Bun.file(new URL('../../scripts/dev.ts', import.meta.url)).text();
		// One branch decides: anything !== RESTART_EXIT_CODE exits with that code. A
		// special case that respawned on 78 would have to name it — refused here.
		expect(source).toContain('code !== RESTART_EXIT_CODE');
		expect(source).not.toMatch(/===\s*78|NOT_INSTALLED_EXIT_CODE\s*\)/);
	});

	test('both systemd units refuse to restart a not-installed exit, and never book it a success', async () => {
		for (const path of ['deploy/dedalo-ts.service', 'deploy/systemd/dedalo-ts@.service']) {
			const unit = await Bun.file(new URL(`../../${path}`, import.meta.url)).text();
			const prevent = unit.match(/^RestartPreventExitStatus=(.+)$/m)?.[1]?.split(/\s+/) ?? [];
			expect(prevent, path).toContain(String(NOT_INSTALLED_EXIT_CODE));
			const success = unit.match(/^SuccessExitStatus=(.+)$/m)?.[1]?.split(/\s+/) ?? [];
			expect(success, path).toContain(String(RESTART_EXIT_CODE));
			expect(success, path).not.toContain(String(NOT_INSTALLED_EXIT_CODE));
		}
	});

	test('systemd does not book the planned restart exit as a failure', async () => {
		for (const [name, unit] of serverUnits()) {
			expect(unit.get('Service.SuccessExitStatus'), name).toEqual([String(RESTART_EXIT_CODE)]);
			// Restart=always is what actually brings it back in production.
			expect(unit.get('Service.Restart'), name).toEqual(['always']);
		}
	});

	// Restart=always is NOT self-sufficient: systemd's default start-limit (5 starts
	// per 10 s) sits right on top of RestartSec=3, so a burst of PLANNED restarts or
	// a slow Postgres can leave the unit `failed` with nothing to bring it back —
	// the exact outage Restart=always is there to prevent.
	test('every server unit widens the crash-loop budget past its own restart cadence', () => {
		for (const [name, unit] of serverUnits()) {
			const seconds = (key: string): number => {
				const value = unit.get(key)?.[0] ?? '';
				expect(value, `${name} ${key}`).toMatch(/^\d+$/);
				return Number(value);
			};
			// The budget must allow at least `burst` restarts at the configured cadence,
			// i.e. the window has to be wider than burst × RestartSec.
			expect(seconds('Unit.StartLimitIntervalSec'), name).toBeGreaterThan(
				seconds('Unit.StartLimitBurst') * seconds('Service.RestartSec'),
			);
		}
	});

	// engineering/PRODUCTION.md promises diffusion runners survive a restart. That
	// promise lives ENTIRELY in this line: systemd's default KillMode=control-group
	// SIGTERMs (then SIGKILLs) every runner alongside the server, truncating long
	// publications mid-flight while the doc still claims they survive.
	test('every server unit signals only the server, so diffusion runners survive', () => {
		for (const [name, unit] of serverUnits())
			expect(unit.get('Service.KillMode'), name).toEqual(['process']);
	});

	// The socket-directory contract (added after a fresh-install 502). The engine
	// binds SERVER_UNIX_SOCKET but does NOT create its parent dir, and /run is a
	// tmpfs wiped every reboot — so the shipped unit MUST create /run/dedalo via
	// RuntimeDirectory, and every shipped consumer of the socket MUST name the one
	// canonical path. A /tmp-vs-/run drift makes the watchdog probe the wrong socket
	// and fire OnFailure=dedalo-ts-restart every 30 s in a loop.
	const CANONICAL_SOCKET = '/run/dedalo/dedalo_ts.sock';
	const STALE_SOCKET = '/tmp/dedalo_ts.sock';

	test('dedalo-ts.service creates the socket dir with RuntimeDirectory=dedalo', async () => {
		const unit = await Bun.file(new URL('../../deploy/dedalo-ts.service', import.meta.url)).text();
		expect(unit).toContain('RuntimeDirectory=dedalo');
	});

	test('the watchdog and the reverse proxy agree on /run/dedalo (no /tmp drift)', async () => {
		const watchdog = await Bun.file(
			new URL('../../deploy/dedalo-ts-watchdog.service', import.meta.url),
		).text();
		const nginx = await Bun.file(new URL('../../deploy/nginx.conf', import.meta.url)).text();

		expect(watchdog).toContain(CANONICAL_SOCKET);
		expect(watchdog).not.toContain(STALE_SOCKET);
		// nginx's upstream must reach the same socket the engine binds.
		expect(nginx).toContain(CANONICAL_SOCKET);
		expect(nginx).not.toContain(STALE_SOCKET);

		// Same for the Apache twin: a drifted socket there is the same 502. The socket is
		// hop 2's (the instance's backend); the host vhost names none (APACHE_TWO_HOP).
		const backend = await Bun.file(
			new URL('../../deploy/apache-backend.conf', import.meta.url),
		).text();
		expect(workVhost(backend)).toContain(`unix:${CANONICAL_SOCKET}|`);
		expect(backend).not.toContain(STALE_SOCKET);
	});

	// THE /health ROUTE (2026-08-24): the engine serves its liveness check at the
	// ORIGIN ROOT (src/server.ts) and the BROWSER client probes it over HTTP
	// (data_manager.js getHealthUrl, the system_info + update_code widgets, service_worker.js).
	// A proxy config that does not route it does not fail loudly: the engine stays
	// healthy while the widget reports it down and the post-update restart poll
	// can never confirm the new version — observed as Apache AH01630 denying
	// /var/www/html/health. Every shipped proxy config must carry the route — AND
	// so must every proxy sample in the manual: an operator copy-pastes the
	// documented vhost, so a hole there reaches production exactly like a hole in
	// deploy/. Three samples were found empty on 2026-08-28 (the docs nginx block
	// and both multi-instance blocks), which is what this list prevents recurring. The
	// multi-instance vhost is now the installer's rendered site, held here the same way.
	test('every shipped proxy config and documented sample routes /health', async () => {
		// deploy/: the configs an operator installs verbatim.
		for (const path of ['deploy/nginx.conf', 'deploy/nginx.simple.conf']) {
			const conf = await Bun.file(new URL(`../../${path}`, import.meta.url)).text();
			expect(conf, `${path} must route /health`).toMatch(/location\s*=\s*\/health\s*\{/);
		}
		// Apache (two hops): the host forwards every path, the backend's work vhost routes /health.
		for (const [host, backend] of APACHE_TWO_HOP) {
			const [hostText, backendText] = [RENDERED_SITES.get(host), RENDERED_SITES.get(backend)];
			const front = hostText?.() ?? readFileSync(join(REPO_ROOT, host), 'utf8');
			const back = backendText?.() ?? readFileSync(join(REPO_ROOT, backend), 'utf8');
			expect(frontHopProblems(front, back), `${host} → ${backend}`).toEqual([]);
			expect(workVhost(back), `${backend} must route /health`).toMatch(
				/^\s*ProxyPass\s+\/health\s+unix:/m,
			);
		}

		// docs/: the page ships BOTH flavours, so it must carry both rules — and so must
		// the site the production installer renders for an instance.
		const page = await Bun.file(
			new URL('../../docs/install/reverse_proxy.md', import.meta.url),
		).text();
		const nginxSite = installerSite('nginx');
		expect(nginxSite, `${INSTALLER_SITE_NGINX} must route /health`).toMatch(
			/location\s*=\s*\/health\s*\{/,
		);
		for (const path of ['docs/install/reverse_proxy.md']) {
			expect(page, `${path}: the nginx sample must route /health`).toMatch(
				/location\s*=\s*\/health\s*\{/,
			);
			// The page's Apache reference IS deploy/apache.conf, the installer's render
			// (RCY-193, reference_apache_site_tripwire): it prints no hand vhost to drift.
			expect(
				page,
				`${path}: the Apache reference is deploy/apache.conf + deploy/apache-backend.conf`,
			).toContain(
				"The reference files are **`deploy/apache.conf`** (the host's site) and **`deploy/apache-backend.conf`**",
			);
			expect(page, `${path}: no hand-written Apache vhost`).not.toMatch(/^\s*<VirtualHost\b/m);
		}
	});

	// EVERY ENGINE ROUTE UNDER /dedalo/ MUST BE PROXIED (2026-08-28). /health was
	// not the only hole: `/dedalo/install/code/`, `/dedalo/ai_models/`,
	// `/dedalo/install/import/hierarchy/` and `/dedalo/upload_tmp/` were routed in
	// NO config and NO documented sample, while their siblings (lib/, tools/,
	// install/import/ontology/) were routed in all six. These paths have no client
	// subtree, so an omitted rule does not fall through to the engine: the
	// `/dedalo/` static alias answers 404 and the request never reaches the
	// socket. The code one is the sharp case — it is the URL the update manifest
	// ADVERTISES to remote installs, and serving a 404 there is exactly the defect
	// core/update/code_serving.ts was written to end.
	//
	// The list is DERIVED from src/, never hand-maintained here, so adding a route
	// and forgetting the proxy layer fails HERE rather than in an operator's
	// install. Two derivations, because the engine declares routes two ways:
	// exported constants, and inline literals in the server.ts routing branches.
	// The second test below is what keeps the FIRST one honest — a route added in
	// either shape has to be classified before this file goes green.

	/** Route prefixes served from disk by the web server, never proxied. */
	const NEVER_PROXIED: ReadonlyMap<string, string> = new Map([
		[
			'/dedalo/media/',
			'media is served FROM DISK by the web server (engineering/PRODUCTION.md): ' +
				'putting the engine in the byte path breaks sendfile, Range and streaming',
		],
	]);

	/**
	 * Engine routes declared as an INLINE literal in a server.ts branch rather
	 * than an exported constant. Each needs a reason, and each is asserted below
	 * with its own matcher because two of them are not plain prefix rules.
	 */
	const LITERAL_ROUTES: ReadonlyMap<string, string> = new Map([
		[
			'/dedalo/install/import/ontology/',
			'ontology-master snapshots (server.ts serveOntologyIoFile); plain prefix rule',
		],
		[
			'/dedalo/core/api/',
			'the JSON API + raw/environment/counters twins; nginx serves it with a ' +
				'REGEX location, so it is asserted separately from the prefix rules',
		],
		[
			'/dedalo/core/component_text_area/tag/',
			'the inline-tag image factory; an EXACT (=) location, not a prefix',
		],
	]);

	/** Read a repo file by path, without percent-encoding surprises. */
	async function repoText(rel: string): Promise<string> {
		const rendered = RENDERED_SITES.get(rel);
		if (rendered !== undefined) return rendered();
		return await Bun.file(fileURLToPath(new URL(`../../${rel}`, import.meta.url))).text();
	}

	/**
	 * Every `/dedalo/…` route prefix the engine exports as a constant — in src/
	 * AND in the tools' server modules, whose routes the router dispatches
	 * through `ToolServerModule.httpRoutes` (e.g. tool_export's
	 * EXPORT_ARTIFACT_URL_PREFIX, unbuffered in nginx for multi-GB downloads).
	 * The last test below proves every LOADED tool route is in this set.
	 */
	async function derivedRoutePrefixes(): Promise<Set<string>> {
		const prefixes = new Set<string>();
		const files: string[] = [];
		const srcDir = fileURLToPath(new URL('../../src/', import.meta.url));
		for await (const rel of new Bun.Glob('**/*.ts').scan({ cwd: srcDir })) {
			files.push(`${srcDir}${rel}`);
		}
		const toolsDir = fileURLToPath(new URL('../../tools/', import.meta.url));
		for await (const rel of new Bun.Glob('tool_*/server/**/*.ts').scan({ cwd: toolsDir })) {
			if (!rel.endsWith('.test.ts')) files.push(`${toolsDir}${rel}`);
		}
		for (const file of files) {
			const text = await Bun.file(file).text();
			// Both shapes the engine uses today: _URL_PREFIX and _URL_BASE. Naming
			// alone is not trusted — the completeness test below cross-checks the
			// result against the routing branches themselves.
			for (const m of text.matchAll(/_URL_(?:PREFIX|BASE)\s*=\s*'(\/dedalo\/[^']*)'/g)) {
				const prefix = (m[1] as string).replace(/\/$/, '');
				if (!NEVER_PROXIED.has(`${prefix}/`)) prefixes.add(prefix);
			}
		}
		return prefixes;
	}

	/** A live (non-commented) rule, so a commented-out block cannot satisfy a gate. */
	function hasLiveRule(text: string, pattern: RegExp): boolean {
		return text.split('\n').some((line) => !line.trim().startsWith('#') && pattern.test(line));
	}

	test('every engine /dedalo/ route prefix is proxied in all configs and samples', async () => {
		const prefixes = await derivedRoutePrefixes();

		// Guard the derivation: a regex that silently stopped matching would make
		// this whole gate vacuous. Pinned to today's set, shrink-only by hand.
		expect([...prefixes].sort()).toEqual([
			'/dedalo/ai_models',
			'/dedalo/export/artifact',
			'/dedalo/install/code',
			'/dedalo/install/import/hierarchy',
			'/dedalo/install/seed_build',
			'/dedalo/lib',
			'/dedalo/tools',
			'/dedalo/upload_tmp',
		]);

		// Each file, with the upstream its own samples use. A rule that names the
		// WRONG upstream (dedalo_site2 in the site1 vhost) must not pass, so the
		// upstream is part of the assertion, not just the location line.
		const nginxFiles: ReadonlyArray<readonly [string, string]> = [
			['deploy/nginx.conf', 'dedalo_ts'],
			['deploy/nginx.simple.conf', 'dedalo_ts'],
			['deploy/nginx.simple-tls.conf.tpl', 'dedalo_ts'],
			['docs/install/reverse_proxy.md', 'dedalo_ts'],
			[INSTALLER_SITE_NGINX, 'dedalo_site1'],
		];
		const all = [...prefixes, ...LITERAL_ROUTES.keys()]
			.map((p) => p.replace(/\/$/, ''))
			// The API prefix is served by a regex location in nginx; asserted below.
			.filter((p) => p !== '/dedalo/core/api');

		for (const [path, upstream] of nginxFiles) {
			const text = await repoText(path);
			for (const prefix of all) {
				// `location [=] <prefix>[/] { … proxy_pass http://<upstream>; }` —
				// the body is part of the match, so a rule with no proxy_pass, or one
				// aimed at another instance, fails.
				const block = new RegExp(
					`location\\s+(?:(?:=|\\^~)\\s+)?${prefix}/?\\s*\\{[^}]*proxy_pass\\s+http://${upstream};`,
				);
				expect(block.test(text), `${path}: nginx must proxy ${prefix} to ${upstream}`).toBe(true);
				expect(
					// `^~` (RCZ-119): a prefix no regex location can take over — still this proxy
					hasLiveRule(text, new RegExp(`^\\s*location\\s+(?:(?:=|\\^~)\\s+)?${prefix}/?\\s*\\{`)),
					`${path}: the ${prefix} rule must not be commented out`,
				).toBe(true);
			}
		}
		// Apache: hop 1 forwards every path whole, hop 2 (the backend's work vhost) routes each.
		for (const [host, backend, socket] of APACHE_TWO_HOP) {
			const back = await repoText(backend);
			expect(frontHopProblems(await repoText(host), back), `${host} → ${backend}`).toEqual([]);
			const text = workVhost(back);
			for (const prefix of all) {
				expect(
					hasLiveRule(text, new RegExp(`^\\s*ProxyPass\\s+${prefix}/?\\s+unix:${socket}\\|`)),
					`${backend}: Apache must proxy ${prefix} to ${socket}`,
				).toBe(true);
			}
		}

		// The API twin, whose nginx form is a regex location.
		for (const [path] of nginxFiles) {
			const text = await repoText(path);
			expect(text, `${path}: nginx must route the /dedalo/core/api/ twin`).toContain(
				'dedalo/core/api/',
			);
		}
	});

	// COMPLETENESS: the derivation above trusts a NAMING CONVENTION, and four of
	// the engine's routes do not follow it (they are inline literals in a
	// server.ts branch). Without this test the gate would silently cover a subset
	// and still read as exhaustive — which is how the four holes survived. Every
	// `/dedalo/…` literal the ROUTER compares against must be classified: proxied,
	// literal-routed, never-proxied, or the client static tree itself.
	test('no engine /dedalo/ route escapes classification', async () => {
		const server = await repoText('src/server.ts');
		const prefixes = await derivedRoutePrefixes();

		// Everything the router routes on: every door of the edge table (core/edge/routes.ts,
		// the router's ONE source of routes since Q4.1 — read as data, exact paths and
		// prefixes) plus any `/dedalo/…` literal server.ts still names (the redirect target).
		const routed = new Set<string>();
		const { EDGE_ROUTES } = await import('../../src/core/edge/routes.ts');
		for (const route of EDGE_ROUTES) {
			const paths = 'exact' in route.match ? [...route.match.exact] : [route.match.prefix];
			for (const path of paths) if (path.startsWith('/dedalo')) routed.add(path);
		}
		// anti-vacuity: the table's /dedalo/ doors are seen (an emptied read is not a pass)
		expect(routed.size).toBeGreaterThan(15);
		for (const m of server.matchAll(/'(\/dedalo\/[^']*)'/g)) {
			routed.add(m[1] as string);
		}

		// Served from disk by the proxy (or answered by its own `location =` rule),
		// so they need no socket route. Each is here with its reason, not matched by
		// a catch-all regex — an unrecognised path must fail, not be absorbed.
		const CLIENT_STATIC: ReadonlyMap<string, string> = new Map([
			['/dedalo', 'entry-point redirect; nginx answers it with `location = /dedalo`'],
			['/dedalo/', 'entry-point redirect twin'],
			['/dedalo/core', 'entry-point redirect'],
			['/dedalo/core/', 'entry-point redirect'],
			['/dedalo/core/page/', 'the redirect TARGET — a real directory in the client tree'],
			['/dedalo/<mediaDir>/', 'a placeholder in a doc comment, not a routed path'],
		]);

		const classified = (path: string): boolean => {
			const bare = path.replace(/\/$/, '');
			if (prefixes.has(bare)) return true;
			if (CLIENT_STATIC.has(path)) return true;
			const startsWithKnown = (keys: Iterable<string>): boolean =>
				[...keys].some((p) => bare.startsWith(p.replace(/\/$/, '')));
			return startsWithKnown(NEVER_PROXIED.keys()) || startsWithKnown(LITERAL_ROUTES.keys());
		};

		const unclassified = [...routed].filter((path) => !classified(path));
		expect(
			unclassified,
			'A /dedalo/ path reached the router with no proxy classification. Add it to ' +
				'the six proxy configs and let it be derived, or record it in ' +
				'LITERAL_ROUTES / NEVER_PROXIED with a written reason.',
		).toEqual([]);
	});

	// The router's THIRD source of routes: the loaded tools' httpRoutes
	// (loader.ts toolHttpRouteFor). No literal in server.ts names them, so the
	// scan above cannot see them — the registry itself is asked here.
	test('every loaded tool route is a derived, proxied prefix', async () => {
		const { loadToolModules } = await import('../../src/core/tools/loader.ts');
		const prefixes = await derivedRoutePrefixes();
		const toolRoutes: string[] = [];
		for (const loaded of (await loadToolModules()).values()) {
			for (const route of loaded.module.httpRoutes ?? []) toolRoutes.push(route.pathPrefix);
		}
		// anti-vacuity: tool_export's download route is one of them
		expect(toolRoutes).toContain('/dedalo/export/artifact/');
		const unproxied = toolRoutes.filter((prefix) => !prefixes.has(prefix.replace(/\/$/, '')));
		expect(
			unproxied,
			'A tool serves a route the proxy census does not derive. Declare its prefix as an ' +
				'exported `*_URL_PREFIX` constant in the tool server module and add it to the six proxy configs.',
		).toEqual([]);
	});

	// -----------------------------------------------------------------------
	// THE CODE-UPDATE ROLLBACK CONTRACT (2026-08-23): the update pipeline
	// (src/core/update/code_update.ts) writes a pending sentinel and restarts;
	// systemd must (a) fire the rollback when the new tree never boots
	// (OnFailure= on the main unit) and (b) let the watchdog SCRIPT choose
	// rollback-vs-restart itself (so its unit must NOT carry an OnFailure=
	// that would race the rollback it just started).
	// -----------------------------------------------------------------------

	test('dedalo-ts.service fires the rollback unit on failure', async () => {
		const unit = await Bun.file(new URL('../../deploy/dedalo-ts.service', import.meta.url)).text();
		expect(unit).toMatch(/^OnFailure=dedalo-ts-rollback\.service$/m);
	});

	test('the rollback unit exists and runs the rollback script on the canonical socket', async () => {
		const unit = await Bun.file(
			new URL('../../deploy/dedalo-ts-rollback.service', import.meta.url),
		).text();
		expect(unit).toContain('dedalo-code-rollback.sh');
		expect(unit).toContain(CANONICAL_SOCKET);
		expect(unit).not.toContain(STALE_SOCKET);
	});

	test('the watchdog unit runs the probe SCRIPT and carries no OnFailure of its own', async () => {
		const unit = await Bun.file(
			new URL('../../deploy/dedalo-ts-watchdog.service', import.meta.url),
		).text();
		// The remedy choice lives in the script; an OnFailure= restart here would
		// race the rollback the script just started.
		expect(unit).toMatch(/^ExecStart=.*dedalo-ts-watchdog\.sh/m);
		expect(unit).not.toMatch(/^OnFailure=/m);
	});

	test('the rollback + watchdog SCRIPTS agree with the pipeline on the sentinel and the socket', async () => {
		const rollback = await Bun.file(
			new URL('../../deploy/dedalo-code-rollback.sh', import.meta.url),
		).text();
		const watchdogSh = await Bun.file(
			new URL('../../deploy/dedalo-ts-watchdog.sh', import.meta.url),
		).text();
		const pipeline = await Bun.file(
			new URL('../../src/core/update/code_update.ts', import.meta.url),
		).text();
		// One sentinel name across writer and both readers.
		for (const text of [rollback, watchdogSh, pipeline]) {
			expect(text).toContain('last_code_update.json');
		}
		// The scripts key on the exact machine-written pending state.
		expect(rollback).toContain('"pending"');
		expect(watchdogSh).toContain('rollback_attempted');
		// Socket literal still agrees (script defaults).
		expect(rollback).toContain(CANONICAL_SOCKET);
		expect(watchdogSh).toContain(CANONICAL_SOCKET);
		// LOAD-BEARING: the backup keeps node_modules (rollback bootability) —
		// the pipeline must not preserve it forward across the swap.
		expect(pipeline).toMatch(/PRESERVE_ROOT_ENTRIES[^\n]*=\s*new Set\(\['\.git'\]\)/);
	});

	// -----------------------------------------------------------------------
	// SUPERVISOR REACHABILITY + BACKUP-ROOT RESOLUTION (2026-08-23 review):
	// (A) the rollback/watchdog scripts' INSTALLED location must be OUTSIDE
	//     the swapped tree — in crash window W1 (old tree renamed away, new
	//     tree not yet in) an in-tree ExecStart has no script to run and the
	//     install is bricked exactly when automatic rollback was the point;
	// (B) the scripts must resolve DEDALO_BACKUP_PATH the way the engine does
	//     (process env, then <private>/.env, then the default) — the units do
	//     not source .env, so a default-only script is silently inert on any
	//     install that relocated backups;
	// (C) a sentinel written pre-swap may name a backupDir that never got
	//     created — four explicit states, driven below against a real fixture.
	// -----------------------------------------------------------------------

	const deployDir = new URL('../../deploy/', import.meta.url).pathname;

	test('every shell script in deploy/ parses (bash -n)', () => {
		const scripts = readdirSync(deployDir).filter((f) => f.endsWith('.sh'));
		expect(scripts.length).toBeGreaterThanOrEqual(4);
		for (const script of scripts) {
			const proc = Bun.spawnSync(['bash', '-n', `${deployDir}${script}`], {
				stderr: 'pipe',
			});
			expect(`${script}: ${proc.stderr.toString()}`).toBe(`${script}: `);
			expect(proc.exitCode).toBe(0);
		}
	});

	test('rollback + watchdog units execute scripts OUTSIDE the app tree (finding A)', async () => {
		// The units name the layout by ROLE (2026-10-12, engineering/PRODUCTION.md
		// §2.2): INSTANCE_DIR holds the app tree, @ROOT_BIN_DIR@ (root's, outside it)
		// the scripts root-started units run.
		const APP_DIR = 'INSTANCE_DIR/';
		for (const unitName of ['dedalo-ts-rollback.service', 'dedalo-ts-watchdog.service']) {
			const unit = await Bun.file(new URL(`../../deploy/${unitName}`, import.meta.url)).text();
			const exec = unit.match(/^ExecStart=(\S+)/m);
			expect(exec).not.toBeNull();
			// The load-bearing property: the executable survives the tree swap.
			expect(exec?.[1]?.startsWith(APP_DIR)).toBe(false);
			// And the out-of-tree home, so docs/units cannot drift apart.
			expect(exec?.[1]?.startsWith('@ROOT_BIN_DIR@/')).toBe(true);
		}
	});

	test('both scripts resolve DEDALO_BACKUP_PATH like the engine, not default-only (finding B)', async () => {
		for (const name of ['dedalo-code-rollback.sh', 'dedalo-ts-watchdog.sh']) {
			const script = await Bun.file(new URL(`../../deploy/${name}`, import.meta.url)).text();
			// process-env override…
			expect(script).toContain('DEDALO_BACKUP_PATH');
			// …then the engine's .env location, honoring DEDALO_PRIVATE_DIR…
			expect(script).toContain('DEDALO_PRIVATE_DIR');
			expect(script).toContain('/.env');
			// …and a LOUD degradation when the file is unreadable.
			expect(script).toContain('falling back to the default backup root');
		}
	});

	// --- fixture drills: the four sentinel states, on a real filesystem -----

	const ROLLBACK_SH = new URL('../../deploy/dedalo-code-rollback.sh', import.meta.url).pathname;

	interface Fixture {
		root: string;
		appDir: string;
		backupRoot: string;
		backupDir: string;
		sentinel: string;
		binDir: string;
		systemctlLog: string;
	}

	function makeFixture(): Fixture {
		const root = mkdtempSync(join(tmpdir(), 'dedalo_rollback_drill_'));
		const appDir = join(root, 'master_dedalo');
		const backupRoot = join(root, 'backups', 'code');
		const backupDir = join(backupRoot, 'backup_stamp1');
		const binDir = join(root, 'bin');
		const systemctlLog = join(root, 'systemctl.log');
		mkdirSync(backupRoot, { recursive: true });
		mkdirSync(binDir, { recursive: true });
		// Stub systemctl (records calls) and curl (health always green).
		writeFileSync(
			join(binDir, 'systemctl'),
			`#!/usr/bin/env bash\necho "systemctl $*" >> "${systemctlLog}"\nexit 0\n`,
		);
		writeFileSync(join(binDir, 'curl'), '#!/usr/bin/env bash\nexit 0\n');
		chmodSync(join(binDir, 'systemctl'), 0o755);
		chmodSync(join(binDir, 'curl'), 0o755);
		return {
			root,
			appDir,
			backupRoot,
			backupDir,
			sentinel: join(backupRoot, 'last_code_update.json'),
			binDir,
			systemctlLog,
		};
	}

	function plantTree(dir: string, marker: string): void {
		mkdirSync(join(dir, 'src'), { recursive: true });
		writeFileSync(join(dir, 'src', 'server.ts'), `// ${marker}\n`);
	}

	function writePendingSentinel(f: Fixture, overrides: Record<string, unknown> = {}): void {
		writeFileSync(
			f.sentinel,
			`${JSON.stringify(
				{
					version: '7.1.0',
					previousVersion: '7.0.0',
					updateMode: 'tree_swap',
					stamp: 'stamp1',
					backupDir: f.backupDir,
					status: 'pending',
					rollback_attempted: false,
					...overrides,
				},
				null,
				'\t',
			)}\n`,
		);
	}

	function runRollback(
		f: Fixture,
		extraEnv: Record<string, string> = {},
		extraArgs: string[] = [],
	): { exitCode: number | null; out: string } {
		const proc = Bun.spawnSync(
			[
				'bash',
				ROLLBACK_SH,
				'--app-dir',
				f.appDir,
				...(extraArgs.length > 0 ? extraArgs : ['--backup-root', f.backupRoot]),
			],
			{
				env: {
					PATH: `${f.binDir}:${Bun.env.PATH ?? ''}`,
					...extraEnv,
				},
				stdout: 'pipe',
				stderr: 'pipe',
			},
		);
		return { exitCode: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString() };
	}

	function sentinelJson(f: Fixture): { status: string; rollback_attempted: boolean } {
		return JSON.parse(readFileSync(f.sentinel, 'utf8')) as {
			status: string;
			rollback_attempted: boolean;
		};
	}

	test('drill state 1 (W1): pending + backupDir exists + APP_DIR gone → restore', () => {
		const f = makeFixture();
		try {
			plantTree(f.backupDir, 'old-tree'); // APP_DIR intentionally absent
			writePendingSentinel(f);
			const r = runRollback(f);
			expect(r.out).toContain('state 1');
			expect(r.exitCode).toBe(0);
			// The backup became the live tree.
			expect(existsSync(join(f.appDir, 'src', 'server.ts'))).toBe(true);
			expect(existsSync(f.backupDir)).toBe(false);
			const s = sentinelJson(f);
			expect(s.status).toBe('rolled_back');
			expect(s.rollback_attempted).toBe(true);
			// The service was actually restarted.
			const calls = readFileSync(f.systemctlLog, 'utf8');
			expect(calls).toContain('systemctl restart dedalo-ts');
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	test('drill state 2: pending + backupDir missing + APP_DIR present → mark, exit 0, touch nothing', () => {
		const f = makeFixture();
		try {
			plantTree(f.appDir, 'live-tree'); // backupDir intentionally never created
			writePendingSentinel(f);
			const r = runRollback(f);
			expect(r.out).toContain('state 2');
			expect(r.exitCode).toBe(0);
			// The live tree is untouched.
			expect(readFileSync(join(f.appDir, 'src', 'server.ts'), 'utf8')).toContain('live-tree');
			// Marked so nothing fires on it again…
			const s = sentinelJson(f);
			expect(s.rollback_attempted).toBe(true);
			// …and NO service restart was issued.
			expect(existsSync(f.systemctlLog)).toBe(false);
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	test('drill state 3: pending + both present → park failed tree, restore backup', () => {
		const f = makeFixture();
		try {
			plantTree(f.appDir, 'failed-new-tree');
			plantTree(f.backupDir, 'old-tree');
			writePendingSentinel(f);
			const r = runRollback(f);
			expect(r.out).toContain('state 3');
			expect(r.exitCode).toBe(0);
			const read = (p: string): string => readFileSync(p, 'utf8');
			expect(read(join(f.appDir, 'src', 'server.ts'))).toContain('old-tree');
			expect(read(join(f.backupRoot, 'failed_stamp1', 'src', 'server.ts'))).toContain(
				'failed-new-tree',
			);
			const s = sentinelJson(f);
			expect(s.status).toBe('rolled_back');
			expect(s.rollback_attempted).toBe(true);
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	test('drill state 4: confirmed / already-attempted / absent sentinel → exit 0, no action', () => {
		const f = makeFixture();
		try {
			plantTree(f.appDir, 'live-tree');
			plantTree(f.backupDir, 'old-tree');
			for (const overrides of [{ status: 'confirmed' }, { rollback_attempted: true }] as Record<
				string,
				unknown
			>[]) {
				writePendingSentinel(f, overrides);
				const r = runRollback(f);
				expect(r.out).toContain('state 4');
				expect(r.exitCode).toBe(0);
			}
			// Absent sentinel.
			rmSync(f.sentinel);
			const r = runRollback(f);
			expect(r.out).toContain('state 4');
			expect(r.exitCode).toBe(0);
			// Never restarted, never moved anything.
			expect(existsSync(f.systemctlLog)).toBe(false);
			expect(readFileSync(join(f.appDir, 'src', 'server.ts'), 'utf8')).toContain('live-tree');
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	// --- P1-4 (2026-12-20): a restore that FAILS or is KILLED never blocks the next one --
	// Driven through the shell drill harness (test/helpers/shell_drill.ts): the tracked
	// script's exact bytes, its real `mv` wrapped so one call can fail or be followed by a
	// SIGKILL. The live set is what serves at APP_DIR: after every injection it is the OLD
	// tree or the NEW (failed) one, whole — and the sentinel stays pending AND unattempted,
	// so the watchdog's next tick rolls back for real.

	const SERVED = ['src/server.ts'];
	const OLD_TREE = { 'src/server.ts': '// old-tree\n' };
	const NEW_TREE = { 'src/server.ts': '// failed-new-tree\n' };

	function rollbackDrill(f: Fixture): ShellDrill {
		const drill = new ShellDrill({
			subject: 'deploy/dedalo-code-rollback.sh',
			root: join(f.root, 'drill'),
		});
		drill.wrap('mv');
		return drill;
	}

	function drillRun(drill: ShellDrill, f: Fixture): { code: number | null; out: string } {
		const run = drill.run(['--no-restart', '--app-dir', f.appDir, '--backup-root', f.backupRoot]);
		return { code: run.code, out: run.stdout + run.stderr };
	}

	test('P1-4: the restore rename FAILS — the failed tree goes back, the backup stays whole, the next run restores', () => {
		const f = makeFixture();
		try {
			plantTree(f.appDir, 'failed-new-tree');
			plantTree(f.backupDir, 'old-tree');
			writePendingSentinel(f);
			const drill = rollbackDrill(f);
			drill.inject(failNth('mv', { id: 'restore_fails', match: { lastArg: f.appDir } }));
			const failed = drillRun(drill, f);
			expect(drill.fired('restore_fails'), 'the restore rename was reached').toBe(true);
			expect(failed.code, failed.out).not.toBe(0);
			expect(failed.out).toContain('the failed tree is back');
			// a whole tree serves (the new one: nothing was restored) and the backup is intact
			expect(
				expectOldOrNewSet(snapshotSet(f.appDir, SERVED), { old: OLD_TREE, new: NEW_TREE }),
			).toBe('new');
			expect(readFileSync(join(f.backupDir, 'src', 'server.ts'), 'utf8')).toContain('old-tree');
			// NOT blocked: the watchdog acts on pending + rollback_attempted false
			expect(sentinelJson(f)).toMatchObject({ status: 'pending', rollback_attempted: false });
			// the next trigger (the fault gone) rolls back for real
			const retried = drillRun(rollbackDrill(f), f);
			expect(retried.code, retried.out).toBe(0);
			expect(
				expectOldOrNewSet(snapshotSet(f.appDir, SERVED), { old: OLD_TREE, new: NEW_TREE }),
			).toBe('old');
			expect(sentinelJson(f)).toMatchObject({ status: 'rolled_back', rollback_attempted: true });
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	test('P1-4: KILLED right after the park (no tree at APP_DIR) — unattempted, and the next run restores', () => {
		const f = makeFixture();
		try {
			plantTree(f.appDir, 'failed-new-tree');
			plantTree(f.backupDir, 'old-tree');
			writePendingSentinel(f);
			const drill = rollbackDrill(f);
			const parked = join(f.backupRoot, 'failed_stamp1');
			drill.inject(killAfter('mv', { id: 'killed_after_park', match: { lastArg: parked } }));
			const killed = drill.run([
				'--no-restart',
				'--app-dir',
				f.appDir,
				'--backup-root',
				f.backupRoot,
			]);
			expect(drill.fired('killed_after_park'), 'the park rename ran').toBe(true);
			expect(killed.signal).toBe('SIGKILL');
			// the crash window itself: no tree served, the sentinel NOT marked (it was, before P1-4)
			expect(existsSync(f.appDir)).toBe(false);
			expect(sentinelJson(f)).toMatchObject({ status: 'pending', rollback_attempted: false });
			// the next trigger finds state 1 and restores the old tree, whole
			const next = drillRun(rollbackDrill(f), f);
			expect(next.code, next.out).toBe(0);
			expect(next.out).toContain('state 1');
			expect(
				expectOldOrNewSet(snapshotSet(f.appDir, SERVED), { old: OLD_TREE, new: NEW_TREE }),
			).toBe('old');
			expect(readFileSync(join(parked, 'src', 'server.ts'), 'utf8')).toContain('failed-new-tree');
			expect(sentinelJson(f)).toMatchObject({ status: 'rolled_back', rollback_attempted: true });
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	test('P1-4: KILLED after the restore, before the marker — the next run finishes it (state 3b)', () => {
		const f = makeFixture();
		try {
			plantTree(f.appDir, 'failed-new-tree');
			// the live tree's .git (the backup lacks it): the killed run never carried it back
			mkdirSync(join(f.appDir, '.git'));
			writeFileSync(join(f.appDir, '.git', 'HEAD'), 'ref: refs/heads/master\n');
			plantTree(f.backupDir, 'old-tree');
			writePendingSentinel(f);
			const drill = rollbackDrill(f);
			drill.inject(killAfter('mv', { id: 'killed_after_restore', match: { lastArg: f.appDir } }));
			const killed = drill.run([
				'--no-restart',
				'--app-dir',
				f.appDir,
				'--backup-root',
				f.backupRoot,
			]);
			expect(drill.fired('killed_after_restore'), 'the restore rename ran').toBe(true);
			expect(killed.signal).toBe('SIGKILL');
			expect(
				expectOldOrNewSet(snapshotSet(f.appDir, SERVED), { old: OLD_TREE, new: NEW_TREE }),
			).toBe('old');
			expect(sentinelJson(f)).toMatchObject({ status: 'pending', rollback_attempted: false });
			const next = drillRun(rollbackDrill(f), f);
			expect(next.code, next.out).toBe(0);
			expect(next.out).toContain('state 3b');
			expect(
				expectOldOrNewSet(snapshotSet(f.appDir, SERVED), { old: OLD_TREE, new: NEW_TREE }),
			).toBe('old');
			// 3b finishes the carry the killed run never reached
			expect(readFileSync(join(f.appDir, '.git', 'HEAD'), 'utf8')).toContain('refs/heads');
			expect(sentinelJson(f)).toMatchObject({ status: 'rolled_back', rollback_attempted: true });
			expect(existsSync(join(f.backupRoot, 'restoring_stamp1'))).toBe(false);
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	test('P1-4: state 1 (nothing to park) KILLED after the restore — the next run is 3b, never state 2', () => {
		const f = makeFixture();
		try {
			plantTree(f.backupDir, 'old-tree'); // crash window W1: no tree at APP_DIR
			writePendingSentinel(f);
			const drill = rollbackDrill(f);
			drill.inject(
				killAfter('mv', { id: 'w1_killed_after_restore', match: { lastArg: f.appDir } }),
			);
			const killed = drill.run([
				'--no-restart',
				'--app-dir',
				f.appDir,
				'--backup-root',
				f.backupRoot,
			]);
			expect(drill.fired('w1_killed_after_restore'), 'the restore rename ran').toBe(true);
			expect(killed.signal).toBe('SIGKILL');
			expect(existsSync(join(f.backupRoot, 'failed_stamp1'))).toBe(false); // nothing parked
			expect(sentinelJson(f)).toMatchObject({ status: 'pending', rollback_attempted: false });
			const next = drillRun(rollbackDrill(f), f);
			expect(next.code, next.out).toBe(0);
			expect(next.out).toContain('state 3b');
			expect(next.out).not.toContain('state 2');
			expect(
				expectOldOrNewSet(snapshotSet(f.appDir, SERVED), { old: OLD_TREE, new: NEW_TREE }),
			).toBe('old');
			expect(sentinelJson(f)).toMatchObject({ status: 'rolled_back', rollback_attempted: true });
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	test('P1-4: the PARK rename fails — APP_DIR untouched, the backup whole, unattempted', () => {
		const f = makeFixture();
		try {
			plantTree(f.appDir, 'failed-new-tree');
			plantTree(f.backupDir, 'old-tree');
			writePendingSentinel(f);
			const drill = rollbackDrill(f);
			const parked = join(f.backupRoot, 'failed_stamp1');
			drill.inject(failNth('mv', { id: 'park_fails', match: { lastArg: parked } }));
			const failed = drillRun(drill, f);
			expect(drill.fired('park_fails'), 'the park rename was reached').toBe(true);
			expect(failed.code, failed.out).not.toBe(0);
			expect(failed.out).toContain('stopped before the restore');
			expect(
				expectOldOrNewSet(snapshotSet(f.appDir, SERVED), { old: OLD_TREE, new: NEW_TREE }),
			).toBe('new');
			expect(readFileSync(join(f.backupDir, 'src', 'server.ts'), 'utf8')).toContain('old-tree');
			expect(sentinelJson(f)).toMatchObject({ status: 'pending', rollback_attempted: false });
			// a stale restore marker beside a whole backup would be harmless — none is left
			expect(existsSync(join(f.backupRoot, 'restoring_stamp1'))).toBe(false);
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	test('P1-4: SIGTERM after the park (systemctl stop mid-rollback) — the failed tree is put back', () => {
		const f = makeFixture();
		try {
			plantTree(f.appDir, 'failed-new-tree');
			plantTree(f.backupDir, 'old-tree');
			writePendingSentinel(f);
			const drill = rollbackDrill(f);
			const parked = join(f.backupRoot, 'failed_stamp1');
			drill.inject(
				signalAfter('mv', 'TERM', { id: 'term_after_park', match: { lastArg: parked } }),
			);
			const stopped = drillRun(drill, f);
			expect(drill.fired('term_after_park'), 'the park rename ran').toBe(true);
			expect(stopped.code, stopped.out).not.toBe(0);
			expect(stopped.out).toContain('the failed tree is back');
			expect(
				expectOldOrNewSet(snapshotSet(f.appDir, SERVED), { old: OLD_TREE, new: NEW_TREE }),
			).toBe('new');
			expect(readFileSync(join(f.backupDir, 'src', 'server.ts'), 'utf8')).toContain('old-tree');
			expect(sentinelJson(f)).toMatchObject({ status: 'pending', rollback_attempted: false });
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	test('P1-4: a failed_<stamp> already beside a live tree — refused (no nesting), nothing moved, unattempted', () => {
		const f = makeFixture();
		try {
			plantTree(f.appDir, 'failed-new-tree');
			plantTree(f.backupDir, 'old-tree');
			const parked = join(f.backupRoot, 'failed_stamp1');
			plantTree(parked, 'leftover');
			writePendingSentinel(f);
			const r = drillRun(rollbackDrill(f), f);
			expect(r.code, r.out).toBe(1);
			expect(r.out).toContain('refusing to nest');
			expect(
				expectOldOrNewSet(snapshotSet(f.appDir, SERVED), { old: OLD_TREE, new: NEW_TREE }),
			).toBe('new');
			expect(readFileSync(join(f.backupDir, 'src', 'server.ts'), 'utf8')).toContain('old-tree');
			expect(readFileSync(join(parked, 'src', 'server.ts'), 'utf8')).toContain('leftover');
			expect(existsSync(join(parked, 'master_dedalo'))).toBe(false);
			expect(sentinelJson(f)).toMatchObject({ status: 'pending', rollback_attempted: false });
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	test('P1-4: the restored tree never goes green — RED, the trees stay put, rolled_back (no loop), no marker', () => {
		const f = makeFixture();
		try {
			plantTree(f.appDir, 'failed-new-tree');
			plantTree(f.backupDir, 'old-tree');
			writePendingSentinel(f);
			const drill = rollbackDrill(f);
			drill.stub('systemctl', '#!/bin/sh\nexit 0\n');
			drill.stub('curl', '#!/bin/sh\nexit 7\n'); // /health never answers
			drill.stub('sleep', '#!/bin/sh\nexit 0\n'); // the 30 s wait, without the wait
			const run = drill.run(['--app-dir', f.appDir, '--backup-root', f.backupRoot]);
			expect(run.code, run.stdout + run.stderr).toBe(1);
			expect(run.stderr).toContain('never went green');
			expect(drill.calls().filter((call) => call.command === 'curl').length).toBe(30);
			// the EXIT trap is disarmed once the restore landed: nothing moves back
			expect(
				expectOldOrNewSet(snapshotSet(f.appDir, SERVED), { old: OLD_TREE, new: NEW_TREE }),
			).toBe('old');
			expect(
				readFileSync(join(f.backupRoot, 'failed_stamp1', 'src', 'server.ts'), 'utf8'),
			).toContain('failed-new-tree');
			// no loop: a dead restored tree is never rolled back again
			expect(sentinelJson(f)).toMatchObject({ status: 'rolled_back', rollback_attempted: true });
			expect(existsSync(join(f.backupRoot, 'restoring_stamp1'))).toBe(false);
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	test('P1-4: the .git carry FAILS — not fatal: the old tree serves and the sentinel says rolled_back', () => {
		const f = makeFixture();
		try {
			plantTree(f.appDir, 'failed-new-tree');
			mkdirSync(join(f.appDir, '.git'));
			writeFileSync(join(f.appDir, '.git', 'HEAD'), 'ref: refs/heads/master\n');
			plantTree(f.backupDir, 'old-tree');
			writePendingSentinel(f);
			const drill = rollbackDrill(f);
			drill.inject(
				failNth('mv', { id: 'git_carry_fails', match: { lastArg: join(f.appDir, '.git') } }),
			);
			const r = drillRun(drill, f);
			expect(drill.fired('git_carry_fails'), 'the .git carry was reached').toBe(true);
			expect(r.code, r.out).toBe(0);
			expect(r.out).toContain('could not carry .git back');
			expect(
				expectOldOrNewSet(snapshotSet(f.appDir, SERVED), { old: OLD_TREE, new: NEW_TREE }),
			).toBe('old');
			expect(existsSync(join(f.backupRoot, 'failed_stamp1', '.git', 'HEAD'))).toBe(true);
			expect(sentinelJson(f)).toMatchObject({ status: 'rolled_back', rollback_attempted: true });
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	test('drill finding B: backup root comes from <private>/.env when env/flag are absent', () => {
		const f = makeFixture();
		try {
			// A relocated backup root, declared ONLY in the private .env.
			const relocatedRoot = join(f.root, 'relocated_backups');
			mkdirSync(relocatedRoot, { recursive: true });
			const privateDir = join(f.root, 'private');
			mkdirSync(privateDir, { recursive: true });
			writeFileSync(
				join(privateDir, '.env'),
				`# comment line\nDEDALO_BACKUP_PATH="${relocatedRoot}"\n`,
			);
			// Sentinel + backup live at the RELOCATED root only.
			const backupDir = join(relocatedRoot, 'backup_stamp1');
			plantTree(f.appDir, 'failed-new-tree');
			plantTree(backupDir, 'old-tree');
			writeFileSync(
				join(relocatedRoot, 'last_code_update.json'),
				`${JSON.stringify({
					version: '7.1.0',
					previousVersion: '7.0.0',
					updateMode: 'tree_swap',
					stamp: 'stamp1',
					backupDir,
					status: 'pending',
					rollback_attempted: false,
				})}\n`,
			);
			// No --backup-root, no DEDALO_BACKUP_PATH in the process env.
			const r = runRollback(f, { DEDALO_PRIVATE_DIR: privateDir }, ['--service', 'dedalo-ts']);
			expect(r.out).toContain('state 3');
			expect(r.exitCode).toBe(0);
			expect(readFileSync(join(f.appDir, 'src', 'server.ts'), 'utf8')).toContain('old-tree');
			expect(existsSync(join(relocatedRoot, 'failed_stamp1'))).toBe(true);
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	// --- the WATCHDOG's remedy, driven: which unit it starts -----------------
	// A templated multi-instance host (docs/install/multi_instance.md) runs ONE
	// out-of-tree script for every instance and names each instance's own
	// restart/rollback units. Defaults must stay the single-instance units.

	const WATCHDOG_SH = new URL('../../deploy/dedalo-ts-watchdog.sh', import.meta.url).pathname;

	/** The /health body the server serves for one boot-schema × data-version state. */
	function bodyOf(schema: BootSchemaStateName, version: DataVersionStateName): string {
		return JSON.stringify(
			buildHealthPayload({
				dbOk: true,
				entity: 'zzsupervisorhealth',
				installDigest: null,
				requestId: 'r',
				bootSchema: schema,
				dataVersion: { state: version, installed: '1.0.0', code: '7.0.0' },
			}),
		);
	}
	const BOOT_FACT_BODIES = (['ok', 'failed', 'skipped'] as const).flatMap((schema) =>
		(['ok', 'pending', 'ahead', 'unreachable', 'unknown'] as const).map((version) =>
			bodyOf(schema, version),
		),
	);

	function runWatchdog(
		f: Fixture,
		healthGreen: boolean,
		extraArgs: string[] = [],
		body = '',
	): { exitCode: number | null; calls: string } {
		// --fail-with-body: a red /health still prints its body (the boot facts)
		writeFileSync(
			join(f.binDir, 'curl'),
			`#!/usr/bin/env bash\nprintf '%s' ${JSON.stringify(body)}\nexit ${healthGreen ? 0 : 22}\n`,
		);
		chmodSync(join(f.binDir, 'curl'), 0o755);
		rmSync(f.systemctlLog, { force: true });
		const proc = Bun.spawnSync(
			['bash', WATCHDOG_SH, '--app-dir', f.appDir, '--backup-root', f.backupRoot, ...extraArgs],
			{ env: { PATH: `${f.binDir}:${Bun.env.PATH ?? ''}` }, stdout: 'pipe', stderr: 'pipe' },
		);
		const calls = existsSync(f.systemctlLog) ? readFileSync(f.systemctlLog, 'utf8') : '';
		return { exitCode: proc.exitCode, calls };
	}

	// --- the BOOT GRACE (finding F3, campaign 2 L7): a red probe of a server still
	// booting is skipped — driven against a stub `systemctl show` and a stub uptime
	// clock, every branch of in_boot_grace, and the no-grace default.

	interface GraceCase {
		name: string;
		state: string;
		/** ActiveEnterTimestampMonotonic, µs since boot. */
		entered: number;
		/** /proc/uptime seconds (null: an unreadable clock). */
		uptime: number | null;
		/** A /run/<dir>/booting marker naming a LIVE pid. */
		marker: boolean;
		flags: boolean;
		restarted: boolean;
	}

	const GRACE_CASES: GraceCase[] = [
		{
			name: 'activating',
			state: 'activating',
			entered: 0,
			uptime: 5000,
			marker: false,
			flags: true,
			restarted: false,
		},
		{
			name: 'active, entered 100 s ago (< 900)',
			state: 'active',
			entered: 4900e6,
			uptime: 5000,
			marker: false,
			flags: true,
			restarted: false,
		},
		{
			name: 'active, entered 4900 s ago',
			state: 'active',
			entered: 100e6,
			uptime: 5000,
			marker: false,
			flags: true,
			restarted: true,
		},
		{
			name: 'booting marker, live pid, 2000 s (< 4 × 900)',
			state: 'active',
			entered: 3000e6,
			uptime: 5000,
			marker: true,
			flags: true,
			restarted: false,
		},
		{
			name: 'booting marker, live pid, 4900 s (> 4 × 900)',
			state: 'active',
			entered: 100e6,
			uptime: 5000,
			marker: true,
			flags: true,
			restarted: true,
		},
		{
			name: 'an unreadable clock never reads as young',
			state: 'active',
			entered: 4900e6,
			uptime: null,
			marker: false,
			flags: true,
			restarted: true,
		},
		{
			name: 'no --service: no grace (the old behaviour)',
			state: 'activating',
			entered: 4900e6,
			uptime: 5000,
			marker: true,
			flags: false,
			restarted: true,
		},
	];

	async function runGrace(
		f: Fixture,
		item: GraceCase,
	): Promise<{ exitCode: number | null; calls: string }> {
		writeFileSync(join(f.root, 'active_state'), `${item.state}\n`);
		writeFileSync(join(f.root, 'entered'), `${item.entered}\n`);
		writeFileSync(
			join(f.binDir, 'systemctl'),
			[
				'#!/usr/bin/env bash',
				'if [ "$1" = show ]; then',
				`  case "$3" in ActiveState) cat "${f.root}/active_state" ;; ActiveEnterTimestampMonotonic) cat "${f.root}/entered" ;; esac`,
				'  exit 0',
				'fi',
				`echo "systemctl $*" >> "${f.systemctlLog}"`,
				'',
			].join('\n'),
		);
		chmodSync(join(f.binDir, 'systemctl'), 0o755);
		const uptime = join(f.root, 'uptime');
		rmSync(uptime, { force: true });
		if (item.uptime !== null) writeFileSync(uptime, `${item.uptime}.42 1234.56\n`);
		const socketDir = join(f.root, 'run');
		mkdirSync(socketDir, { recursive: true, mode: 0o750 });
		const socket = join(socketDir, 'dedalo_ts.sock');
		rmSync(bootMarkerPath(socket), { force: true });
		// The marker is planted by THE ENGINE'S OWN PRODUCER (T1-26, core/update/boot_marker.ts):
		// producer and consumer share one name and one format, measured end to end.
		if (item.marker)
			expect((await writeBootMarker(socket, { supervised: true })).outcome).toBe('written');
		const flags = item.flags
			? ['--service', 'dedalo-ts@demo.service', '--grace', '900', '--uptime-file', uptime]
			: [];
		return runWatchdog(f, false, ['--socket', socket, ...flags]);
	}

	test('watchdog boot grace: a booting server is skipped, a dead one restarted — every branch', async () => {
		const f = makeFixture();
		try {
			plantTree(f.appDir, 'live-tree');
			const seen: { name: string; restarted: boolean; exit: number | null }[] = [];
			for (const item of GRACE_CASES) {
				const run = await runGrace(f, item);
				seen.push({
					name: item.name,
					restarted: run.calls.includes('systemctl start dedalo-ts-restart.service'),
					exit: run.exitCode,
				});
			}
			expect(seen).toEqual(
				GRACE_CASES.map((item) => ({
					name: item.name,
					restarted: item.restarted,
					exit: item.restarted ? 1 : 0,
				})),
			);
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	// --- the NOT-INSTALLED refusal (exit 78): the watchdog must not override the units'
	// RestartPreventExitStatus by starting the restart unit every 30 s. Driven against a
	// stub `systemctl show` answering each property in its own call; a crashed unit (a
	// non-78 status) is the control that still gets its restart.

	function runRefusal(
		f: Fixture,
		status: string,
	): { exitCode: number | null; calls: string; err: string } {
		writeFileSync(
			join(f.binDir, 'systemctl'),
			[
				'#!/usr/bin/env bash',
				'if [ "$1" = show ]; then',
				`  case "$3" in ActiveState) echo failed ;; ActiveEnterTimestampMonotonic) echo 0 ;; Result) echo exit-code ;; ExecMainStatus) echo ${status} ;; esac`,
				'  exit 0',
				'fi',
				`echo "systemctl $*" >> "${f.systemctlLog}"`,
				'',
			].join('\n'),
		);
		chmodSync(join(f.binDir, 'systemctl'), 0o755);
		writeFileSync(join(f.binDir, 'curl'), '#!/usr/bin/env bash\nexit 22\n');
		chmodSync(join(f.binDir, 'curl'), 0o755);
		rmSync(f.systemctlLog, { force: true });
		const socketDir = join(f.root, 'run');
		mkdirSync(socketDir, { recursive: true });
		const proc = Bun.spawnSync(
			[
				'bash',
				WATCHDOG_SH,
				'--app-dir',
				f.appDir,
				'--backup-root',
				f.backupRoot,
				'--socket',
				join(socketDir, 'dedalo_ts.sock'),
				'--service',
				'dedalo-ts@demo.service',
			],
			{ env: { PATH: `${f.binDir}:${Bun.env.PATH ?? ''}` }, stdout: 'pipe', stderr: 'pipe' },
		);
		const calls = existsSync(f.systemctlLog) ? readFileSync(f.systemctlLog, 'utf8') : '';
		return { exitCode: proc.exitCode, calls, err: proc.stderr.toString() };
	}

	test(`watchdog: a unit that failed with exit ${NOT_INSTALLED_EXIT_CODE} is NOT restarted (a crash still is)`, () => {
		const f = makeFixture();
		try {
			plantTree(f.appDir, 'live-tree');
			const refused = runRefusal(f, String(NOT_INSTALLED_EXIT_CODE));
			expect(refused.exitCode).toBe(0);
			expect(refused.calls).toBe('');
			expect(refused.err).toContain(
				`dedalo-ts@demo.service refused to start (exit ${NOT_INSTALLED_EXIT_CODE}: not installed / configuration missing) — not restarting`,
			);
			const crashed = runRefusal(f, '1');
			expect(crashed.exitCode).toBe(1);
			expect(crashed.calls).toBe('systemctl start dedalo-ts-restart.service\n');
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	// --- the per-instance rollback unit's flags: --check decides, --no-restart restarts nothing,
	// a sentinel naming a path outside the backup root (or a link) is refused.

	test('rollback --check / --no-restart / foreign paths: the instance-run half of dedalo-ts-rollback@', () => {
		const f = makeFixture();
		try {
			plantTree(f.appDir, 'failed-new-tree');
			plantTree(f.backupDir, 'old-tree');
			// --check: nothing recorded → 1; pending, unattempted → 0; changes nothing.
			expect(runRollback(f, {}, ['--backup-root', f.backupRoot, '--check']).exitCode).toBe(1);
			writePendingSentinel(f);
			expect(runRollback(f, {}, ['--backup-root', f.backupRoot, '--check']).exitCode).toBe(0);
			expect(sentinelJson(f).rollback_attempted).toBe(false);
			// A backupDir outside the backup root: refused, nothing moved.
			const outside = join(f.root, 'elsewhere');
			plantTree(outside, 'foreign');
			writePendingSentinel(f, { backupDir: outside });
			const refused = runRollback(f, {}, ['--backup-root', f.backupRoot, '--no-restart']);
			expect(refused.exitCode).toBe(1);
			expect(refused.out).toContain('outside the backup root');
			expect(readFileSync(join(f.appDir, 'src', 'server.ts'), 'utf8')).toContain('failed-new-tree');
			// A sentinel that is a symbolic link: refused.
			rmSync(f.sentinel);
			writeFileSync(
				join(f.root, 'planted.json'),
				'{"status": "pending", "rollback_attempted": false}\n',
			);
			symlinkSync(join(f.root, 'planted.json'), f.sentinel);
			expect(runRollback(f, {}, ['--backup-root', f.backupRoot, '--no-restart']).out).toContain(
				'is a symbolic link',
			);
			rmSync(f.sentinel);
			// --no-restart: the restore happens, NO systemctl call (the unit restarts as root).
			writePendingSentinel(f);
			const restored = runRollback(f, {}, ['--backup-root', f.backupRoot, '--no-restart']);
			expect(restored.exitCode).toBe(0);
			expect(readFileSync(join(f.appDir, 'src', 'server.ts'), 'utf8')).toContain('old-tree');
			expect(existsSync(f.systemctlLog)).toBe(false);
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	test('watchdog drill: green → nothing; red → restart unit; red + pending update → rollback unit (default and named units)', () => {
		const f = makeFixture();
		try {
			plantTree(f.appDir, 'live-tree');
			const named = [
				'--restart-unit',
				'dedalo-ts-restart@site1.service',
				'--rollback-unit',
				'dedalo-ts-rollback@site1.service',
			];

			const green = runWatchdog(f, true, named);
			expect(green.exitCode).toBe(0);
			expect(green.calls).toBe('');

			// Red, no sentinel: a restart, of the unit the flags name.
			expect(runWatchdog(f, false).calls).toBe('systemctl start dedalo-ts-restart.service\n');
			const redNamed = runWatchdog(f, false, named);
			expect(redNamed.exitCode).toBe(1);
			expect(redNamed.calls).toBe('systemctl start dedalo-ts-restart@site1.service\n');

			// Red with a pending, unattempted update: the rollback, never a restart.
			writePendingSentinel(f);
			expect(runWatchdog(f, false).calls).toBe('systemctl start dedalo-ts-rollback.service\n');
			expect(runWatchdog(f, false, named).calls).toBe(
				'systemctl start dedalo-ts-rollback@site1.service\n',
			);

			// Already attempted: back to a restart.
			writePendingSentinel(f, { rollback_attempted: true });
			expect(runWatchdog(f, false, named).calls).toBe(
				'systemctl start dedalo-ts-restart@site1.service\n',
			);

			// BOOT FACTS (update audit 2026-10-29, U-01/U-04, D-2; RCX-069): a red
			// /health on a fact no restart changes NEEDS A HUMAN — no restart loop, no
			// rollback. Which reds those are is the SERVER's decision: every body here
			// is what buildHealthPayload serves for one (boot schema × data version)
			// combination, and the script must restart exactly the others.
			let humanCases = 0;
			for (const body of BOOT_FACT_BODIES) {
				const parsed = JSON.parse(body) as { result: string; needs_human?: true };
				if (parsed.result === 'ok') continue;
				const run = runWatchdog(f, false, named, body);
				expect(run.exitCode).toBe(1);
				if (parsed.needs_human === true) humanCases++;
				expect(run.calls, body).toBe(
					parsed.needs_human === true ? '' : 'systemctl start dedalo-ts-restart@site1.service\n',
				);
			}
			// failed × every version, and ahead/unreachable × the rest (anti-vacuity)
			expect(humanCases).toBe(9);
			const schemaFailed = bodyOf('failed', 'ok');
			// a data update merely PENDING is not a boot-fact red: a restart as before
			const pendingData =
				'{"result":"error","db":"down","data_version":{"state":"pending","installed":"7.0.0","code":"7.1.0"}}';
			expect(runWatchdog(f, false, named, pendingData).calls).toBe(
				'systemctl start dedalo-ts-restart@site1.service\n',
			);
			// a PENDING update still rolls back first: its failed migration moved nothing
			writePendingSentinel(f);
			expect(runWatchdog(f, false, named, schemaFailed).calls).toBe(
				'systemctl start dedalo-ts-rollback@site1.service\n',
			);
			// needs_restore is never rolled back; with no boot fact on THIS boot (a
			// human repaired the database, then the server hung) a restart is due
			writePendingSentinel(f, { status: 'needs_restore' });
			expect(runWatchdog(f, false, named, schemaFailed).calls).toBe('');
			expect(runWatchdog(f, false, named).calls).toBe(
				'systemctl start dedalo-ts-restart@site1.service\n',
			);
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	// --- RDA-608: a rollback ends with the restored tree RUNNING ---------------------
	// A systemd of three verbs, with the one semantic the finding turns on: `start` of an
	// ACTIVE unit does nothing. A process is the tree it was started from. The rollback and
	// restart units are run from their shipped files, line by line.

	const DEPLOY = new URL('../../deploy/', import.meta.url).pathname;

	/** The unit's own `+/usr/bin/systemctl …` / ExecStart systemctl lines, for instance site1. */
	function unitSystemctlLines(file: string): string {
		return readFileSync(join(DEPLOY, file), 'utf8')
			.split('\n')
			.flatMap((line) => /^ExecStart(?:Post)?=\+?\/usr\/bin\/(systemctl .*)$/.exec(line)?.[1] ?? [])
			.join('\n')
			.replaceAll('%i', 'site1');
	}

	function plantSystemd(f: Fixture, rollbackUnit: string, server: string): void {
		const running = join(f.root, 'running');
		const rollback = `bash '${ROLLBACK_SH}' --app-dir '${f.appDir}' --backup-root '${f.backupRoot}'`;
		writeFileSync(
			join(f.binDir, 'systemctl'),
			`#!/usr/bin/env bash
verb="$1"; shift
[ "\${1:-}" = --no-block ] && shift
boot() { cp '${f.appDir}/src/server.ts' '${running}'; }
case "$verb \${1%.service}" in
	"start ${server}") [ -e '${running}' ] || boot ;;
	"restart ${server}") boot ;;
	"start ROLLBACK")
		${rollback} --check || exit 0
		${rollback} --no-restart || exit 1
		${unitSystemctlLines(rollbackUnit)}
		;;
	"start RESTART")
		${unitSystemctlLines('systemd/dedalo-ts-restart@.service').replaceAll('dedalo-ts@site1', server)}
		;;
esac
exit 0
`,
		);
		chmodSync(join(f.binDir, 'systemctl'), 0o755);
	}

	/** One watchdog tick: /health is the RUNNING process's (the failed tree needs a human). */
	function tick(f: Fixture): void {
		writeFileSync(
			join(f.binDir, 'curl'),
			`#!/usr/bin/env bash\ngrep -q old-tree '${join(f.root, 'running')}' && exit 0\nprintf '%s' ${JSON.stringify(bodyOf('failed', 'ok'))}\nexit 22\n`,
		);
		chmodSync(join(f.binDir, 'curl'), 0o755);
		const units = ['--restart-unit', 'RESTART.service', '--rollback-unit', 'ROLLBACK.service'];
		Bun.spawnSync(
			['bash', WATCHDOG_SH, '--app-dir', f.appDir, '--backup-root', f.backupRoot, ...units],
			{ env: { PATH: `${f.binDir}:${Bun.env.PATH ?? ''}` }, stdout: 'pipe', stderr: 'pipe' },
		);
	}

	for (const [unit, server] of [
		['systemd/dedalo-ts-rollback@.service', 'dedalo-ts@site1'],
		['dedalo-ts-rollback.service', 'dedalo-ts'],
	] as const) {
		for (const trigger of ['watchdog (the failed process runs)', 'OnFailure (it is dead)']) {
			test(`RDA-608: ${unit}, fired by ${trigger}: the restored tree is what runs`, () => {
				const f = makeFixture();
				try {
					plantTree(f.appDir, 'failed-new-tree');
					plantTree(f.backupDir, 'old-tree');
					writePendingSentinel(f);
					plantSystemd(f, unit, server);
					const running = join(f.root, 'running');
					if (trigger.startsWith('watchdog')) {
						cpSync(join(f.appDir, 'src', 'server.ts'), running);
						tick(f);
						tick(f); // the tick after it: never "needs a human" over a process of the failed tree
					} else {
						Bun.spawnSync([join(f.binDir, 'systemctl'), 'start', 'ROLLBACK.service'], {
							env: { PATH: `${f.binDir}:${Bun.env.PATH ?? ''}` },
						});
					}
					expect(sentinelJson(f).status).toBe('rolled_back');
					expect(readFileSync(running, 'utf8')).toContain('old-tree');
				} finally {
					rmSync(f.root, { recursive: true, force: true });
				}
			});
		}
	}

	for (const [unit, server] of [
		['systemd/dedalo-ts-rollback@.service', 'dedalo-ts@site1'],
		['dedalo-ts-rollback.service', 'dedalo-ts'],
	] as const) {
		test(`RDA-1157: ${unit} in state 2 restarts the service once, then skips itself`, () => {
			const f = makeFixture();
			try {
				plantTree(f.appDir, 'live-tree'); // the swap never happened: no backupDir
				writePendingSentinel(f);
				plantSystemd(f, unit, server);
				const running = join(f.root, 'running');
				writeFileSync(running, 'the process of before');
				const start = () =>
					Bun.spawnSync([join(f.binDir, 'systemctl'), 'start', 'ROLLBACK.service'], {
						env: { PATH: `${f.binDir}:${Bun.env.PATH ?? ''}` },
					});
				start();
				expect(sentinelJson(f)).toMatchObject({ status: 'pending', rollback_attempted: true });
				expect(readFileSync(running, 'utf8')).toContain('live-tree');
				writeFileSync(running, 'the process of now');
				start();
				expect(readFileSync(running, 'utf8')).toBe('the process of now');
			} finally {
				rmSync(f.root, { recursive: true, force: true });
			}
		});
	}

	test('RDA-608: the script run by hand over a live failed process restarts it before it says GREEN', () => {
		const f = makeFixture();
		try {
			plantTree(f.appDir, 'failed-new-tree');
			plantTree(f.backupDir, 'old-tree');
			writePendingSentinel(f);
			plantSystemd(f, 'dedalo-ts-rollback.service', 'dedalo-ts');
			cpSync(join(f.appDir, 'src', 'server.ts'), join(f.root, 'running'));
			expect(runRollback(f).out).toContain('GREEN');
			expect(readFileSync(join(f.root, 'running'), 'utf8')).toContain('old-tree');
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	});

	// --- RCY-192: the root watchdog's reads of SERVICE-USER files are bounded -------
	// The boot marker (the engine's RuntimeDirectory) and the update sentinel (the code
	// backup root) are written by the service user; the watchdog reads them as ROOT
	// every 30 s. A planted FIFO, a huge sparse file (the largest the filesystem takes:
	// an 8E-class file reads forever), a link to /dev/zero or to that sparse file must
	// end the probe in bounded time with the SAFE verdict: 'no marker' (a red server is
	// restarted, not skipped) and 'not pending' (restarted, not rolled back).

	type Hostile = 'fifo' | 'sparse' | 'link-dev-zero' | 'link-sparse';
	const HOSTILE: readonly Hostile[] = ['fifo', 'sparse', 'link-dev-zero', 'link-sparse'];
	/** Bounded = well under any unbounded read, above the probe's own 2 s read bound on a loaded tier. */
	const HOSTILE_BOUND_MS = 10_000;

	/** A sparse regular file as large as the filesystem allows (8 PiB down to 1 TiB). */
	function plantSparse(path: string): void {
		for (const size of [2 ** 53 - 1, 2 ** 50, 2 ** 44, 2 ** 40]) {
			writeFileSync(path, '');
			try {
				truncateSync(path, size);
				return;
			} catch {
				// this filesystem's limit is lower: the next size
			}
		}
		throw new Error(`no sparse file of at least 1 TiB could be planted at ${path}`);
	}

	function plantHostile(path: string, kind: Hostile): void {
		rmSync(path, { force: true });
		rmSync(`${path}.target`, { force: true });
		if (kind === 'fifo') {
			expect(Bun.spawnSync(['mkfifo', path]).exitCode).toBe(0);
		} else if (kind === 'sparse') {
			plantSparse(path);
		} else if (kind === 'link-dev-zero') {
			symlinkSync('/dev/zero', path);
		} else {
			plantSparse(`${path}.target`);
			symlinkSync(`${path}.target`, path);
		}
	}

	/**
	 * One probe, bounded by the gate itself: an unbounded script is killed at 30 s (then
	 * red) — its whole process GROUP, so a read it left running (a `head` of a sparse
	 * file in a command substitution) does not outlive the gate.
	 */
	function runBoundedProbe(
		f: Fixture,
		args: string[],
	): { exitCode: number | null; calls: string; ms: number } {
		rmSync(f.systemctlLog, { force: true });
		const started = performance.now();
		const proc = Bun.spawnSync(
			['bash', WATCHDOG_SH, '--app-dir', f.appDir, '--backup-root', f.backupRoot, ...args],
			{
				env: { PATH: `${f.binDir}:${Bun.env.PATH ?? ''}` },
				stdout: 'pipe',
				stderr: 'pipe',
				timeout: 30_000,
				killSignal: 'SIGKILL',
				detached: true,
			},
		);
		const ms = performance.now() - started;
		try {
			process.kill(-proc.pid, 'SIGKILL');
		} catch {
			// ESRCH: the group is empty (the normal, bounded case)
		}
		const calls = existsSync(f.systemctlLog) ? readFileSync(f.systemctlLog, 'utf8') : '';
		return { exitCode: proc.exitCode, calls, ms };
	}

	/** /health answers red (no body). */
	function redHealth(f: Fixture): void {
		writeFileSync(join(f.binDir, 'curl'), '#!/usr/bin/env bash\nexit 22\n');
		chmodSync(join(f.binDir, 'curl'), 0o755);
	}

	/** The boot-grace situation where a LIVE marker decides: active 2000 s (> 900, < 4 × 900). */
	function markerSituation(f: Fixture): { args: string[]; marker: string } {
		writeFileSync(
			join(f.binDir, 'systemctl'),
			[
				'#!/usr/bin/env bash',
				'if [ "$1" = show ]; then',
				'  case "$3" in ActiveState) echo active ;; ActiveEnterTimestampMonotonic) echo 3000000000 ;; esac',
				'  exit 0',
				'fi',
				`echo "systemctl $*" >> "${f.systemctlLog}"`,
				'',
			].join('\n'),
		);
		chmodSync(join(f.binDir, 'systemctl'), 0o755);
		const uptime = join(f.root, 'uptime');
		writeFileSync(uptime, '5000.42 1234.56\n');
		const socketDir = join(f.root, 'run');
		mkdirSync(socketDir, { recursive: true, mode: 0o750 });
		const socket = join(socketDir, 'dedalo_ts.sock');
		const args = ['--socket', socket, '--service', 'dedalo-ts@demo.service', '--grace', '900'];
		return { args: [...args, '--uptime-file', uptime], marker: bootMarkerPath(socket) };
	}

	/** Each kind planted at `path`, one probe each: its exit, its remedy, whether it was bounded. */
	function hostileVerdicts(
		f: Fixture,
		path: string,
		args: string[],
	): { kind: string; exit: number | null; calls: string; bounded: boolean }[] {
		return HOSTILE.map((kind) => {
			plantHostile(path, kind);
			const run = runBoundedProbe(f, args);
			return { kind, exit: run.exitCode, calls: run.calls, bounded: run.ms < HOSTILE_BOUND_MS };
		});
	}

	/** What every hostile kind must answer: a red probe, the RESTART unit, in bounded time. */
	function restartedEach(kinds: readonly string[]) {
		return kinds.map((kind) => ({
			kind,
			exit: 1,
			calls: 'systemctl start dedalo-ts-restart.service\n',
			bounded: true,
		}));
	}

	test('RCY-192: a hostile BOOT MARKER (FIFO, sparse, link to /dev/zero or to a sparse file) reads as "no marker", in bounded time', () => {
		const f = makeFixture();
		try {
			plantTree(f.appDir, 'live-tree');
			redHealth(f);
			const { args, marker } = markerSituation(f);
			// CONTROL: a well-formed marker naming a live pid (this process) IS read — skipped.
			writeFileSync(marker, `${process.pid}\n`);
			const control = runBoundedProbe(f, args);
			expect({ exit: control.exitCode, calls: control.calls }).toEqual({ exit: 0, calls: '' });
			expect(hostileVerdicts(f, marker, args)).toEqual(restartedEach(HOSTILE));
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	}, 180_000);

	test('RCY-192: a hostile UPDATE SENTINEL (oversized, FIFO, sparse, link to /dev/zero or to a sparse file) reads as "not pending", in bounded time', () => {
		const f = makeFixture();
		try {
			plantTree(f.appDir, 'live-tree');
			redHealth(f);
			// CONTROL: a well-formed pending sentinel IS read — the rollback.
			writePendingSentinel(f);
			expect(runBoundedProbe(f, []).calls).toBe('systemctl start dedalo-ts-rollback.service\n');
			// Oversized: a pending sentinel past the cap is not one the engine wrote.
			writeFileSync(
				f.sentinel,
				`{"status":"pending","rollback_attempted":false,"pad":"${'x'.repeat(70_000)}"}\n`,
			);
			const over = runBoundedProbe(f, []);
			const oversized = {
				kind: 'oversized',
				exit: over.exitCode,
				calls: over.calls,
				bounded: over.ms < HOSTILE_BOUND_MS,
			};
			expect([oversized, ...hostileVerdicts(f, f.sentinel, [])]).toEqual(
				restartedEach(['oversized', ...HOSTILE]),
			);
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	}, 180_000);

	test('RCY-192: a /health body past its cap is red, never read whole', () => {
		const f = makeFixture();
		try {
			plantTree(f.appDir, 'live-tree');
			// A 'green' answer of 200 MB: curl exits 0 only if every write succeeded.
			writeFileSync(
				join(f.binDir, 'curl'),
				'#!/usr/bin/env bash\nhead -c 200000000 /dev/zero | tr "\\0" x || exit 23\n',
			);
			chmodSync(join(f.binDir, 'curl'), 0o755);
			const run = runBoundedProbe(f, []);
			expect(run.ms).toBeLessThan(HOSTILE_BOUND_MS);
			expect({ exit: run.exitCode, calls: run.calls }).toEqual({
				exit: 1,
				calls: 'systemctl start dedalo-ts-restart.service\n',
			});
		} finally {
			rmSync(f.root, { recursive: true, force: true });
		}
	}, 60_000);

	// --- RCY-192: both watchdog units carry a START TIMEOUT (a oneshot has none by
	// default; a stuck run keeps the 30 s timer from ever starting it again). Measured on
	// the unit as systemd reads it: the installer's rendered template MERGED with its
	// drop-in, for every OS row, and the hand-install unit.

	type ParsedUnit = Map<string, Map<string, string[]>>;

	/** systemd's reading of a unit: [section] → key → every assignment in order (continuations joined). */
	function parseUnit(text: string): ParsedUnit {
		const sections: ParsedUnit = new Map();
		let current: Map<string, string[]> | null = null;
		for (const raw of text.replace(/\\\n/g, ' ').split('\n')) {
			const line = raw.trim();
			if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
			const header = /^\[(.+)\]$/.exec(line)?.[1];
			if (header !== undefined) {
				current = sections.get(header) ?? new Map();
				sections.set(header, current);
				continue;
			}
			const eq = line.indexOf('=');
			if (current === null || eq < 0) continue;
			const key = line.slice(0, eq).trim();
			current.set(key, [...(current.get(key) ?? []), line.slice(eq + 1).trim()]);
		}
		return sections;
	}

	/** A systemd time span in seconds ('300', '5min', '1min 30s'); 'infinity' or '' → Infinity. */
	function timespanSeconds(value: string): number {
		const factor: Record<string, number> = { '': 1, s: 1, sec: 1, m: 60, min: 60, h: 3600 };
		if (value === '' || value === 'infinity') return Number.POSITIVE_INFINITY;
		let total = 0;
		for (const part of value.split(/\s+/)) {
			const match = /^(\d+)([a-z]*)$/.exec(part);
			const unit = match === null ? undefined : factor[match[2] as string];
			if (match === null || unit === undefined) return Number.NaN;
			total += Number(match[1]) * unit;
		}
		return total;
	}

	/** The [Service] start timeout systemd applies (TimeoutStartSec, else TimeoutSec; none → Infinity). */
	function startTimeoutOf(unit: ParsedUnit): number {
		const service = unit.get('Service') ?? new Map<string, string[]>();
		const value = service.get('TimeoutStartSec')?.at(-1) ?? service.get('TimeoutSec')?.at(-1);
		return value === undefined ? Number.POSITIVE_INFINITY : timespanSeconds(value);
	}

	/** Above the script's own budget (10 s curl, 2 s reads), finite, short of the 15-min boot grace. */
	function boundedStart(unit: ParsedUnit): boolean {
		const seconds = startTimeoutOf(unit);
		return seconds >= 30 && seconds <= 900;
	}

	test('RCY-192: both watchdog units (rendered template + drop-in on every row; the hand unit) carry a finite start timeout', async () => {
		const seen: { unit: string; bounded: boolean }[] = [];
		const rows = HOST_VARIANTS.filter((item) => item.web === 'nginx' && item.tls === 'letsencrypt');
		for (const variant of rows) {
			const ctx = productionPlanCtx(variant);
			const template = renderTemplate('dedalo-ts-watchdog@.service', ctx.row, REPO_ROOT);
			const dropin = watchdogDropin(ctx.paths, dropinStamp(ctx.paths.instance, 'sha256:0'));
			const unit = parseUnit(`${template}\n${dropin}`);
			// anti-vacuity: the merged unit IS the oneshot watchdog (its drop-in's script)
			expect(unit.get('Service')?.get('ExecStart')?.at(-1)).toContain('dedalo-ts-watchdog.sh');
			expect(unit.get('Service')?.get('Type')?.at(-1)).toBe('oneshot');
			seen.push({ unit: `${variant.os}: template + drop-in`, bounded: boundedStart(unit) });
		}
		const hand = parseUnit(
			await Bun.file(new URL('../../deploy/dedalo-ts-watchdog.service', import.meta.url)).text(),
		);
		expect(hand.get('Service')?.get('Type')?.at(-1)).toBe('oneshot');
		seen.push({ unit: 'hand-install', bounded: boundedStart(hand) });
		expect(seen.length).toBeGreaterThan(1);
		expect(seen).toEqual(seen.map((item) => ({ unit: item.unit, bounded: true })));
	});
});

// The hop-1 judge reads the port through worker parameters, and a port that disagrees still
// goes red (RCZ-155 added `connectiontimeout=5 timeout=300` to the shipped ProxyPass).
describe('frontHopProblems: positive controls', () => {
	const backend = (port: number) =>
		`Listen 127.0.0.1:${port}\n<VirtualHost 127.0.0.1:${port}>\n</VirtualHost>\n`;
	const host = (rest: string) => `<VirtualHost *:443>\n\tProxyPass / ${rest}\n</VirtualHost>\n`;
	test('bare and parameterised rules on the backend port pass', () => {
		expect(frontHopProblems(host('http://127.0.0.1:648/'), backend(648))).toEqual([]);
		expect(
			frontHopProblems(host('http://127.0.0.1:648/ connectiontimeout=5 timeout=300'), backend(648)),
		).toEqual([]);
	});
	test('a wrong port, a non-loopback target, an exclusion or a stray token is caught', () => {
		const wrong = frontHopProblems(
			host('http://127.0.0.1:649/ connectiontimeout=5 timeout=300'),
			backend(648),
		);
		expect(wrong.length).toBe(2);
		expect(wrong[0]).toContain("the backend does not listen on the host's port 649");
		expect(frontHopProblems(host('http://10.0.0.1:648/'), backend(648)).length).toBeGreaterThan(0);
		expect(frontHopProblems(host('!'), backend(648)).length).toBeGreaterThan(0);
		expect(
			frontHopProblems(host('http://127.0.0.1:648/ connectiontimeout=5 junk'), backend(648)).length,
		).toBeGreaterThan(0);
	});
});

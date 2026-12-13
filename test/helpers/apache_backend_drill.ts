/**
 * THE INSTANCE'S OWN APACHE BACKEND IN A DRILL (owner ruling E4 — every Apache
 * instance runs its own httpd; the host vhost proxies to it with a secret
 * header). The drills that serve the installer's Apache render serve BOTH
 * halves: the host site (renderApacheSite) and this backend
 * (renderApacheBackend), so what they measure is the topology an install
 * leaves, never a single-process shortcut.
 *
 *  - `localApacheBackend`: the render run as the caller's uid on 127.0.0.1
 *    (the user-mode Apache of scripts/lib/web_server_harness.ts). SIX lines are
 *    swapped, each for a scratch twin, and each swap must match EXACTLY once
 *    (a render that moved throws here, never runs half-swapped): the runtime
 *    dir, pid file and mutex (systemd's RuntimeDirectory on a host), the
 *    types file (the host's /etc/mime.types), the error log (the journal on a
 *    host), the empty document root (the installer makes /var/www/empty). The module dir is the local Apache's (`apxs -q LIBEXECDIR`).
 *    Every other byte is the installer's.
 *  - `containerApacheBackend`: the shell lines that start the UNCHANGED render
 *    in the dedalo-ci Debian image, unprivileged (www-data standing in for
 *    dw_<i>), its runtime dir made as systemd's RuntimeDirectory would.
 *
 * One fixed drill secret (never a host's): the host include sends it, the
 * backend include requires it.
 *
 * WHERE IT WRITES: only under the OS temp dir (or /tmp) — the caller's own mkdtemp
 * scratch. Every writer asks `assertDrillScratch` before its first write and refuses
 * (writing nothing) any other path: the render names host paths (/etc/apache2/…), so a
 * caller that handed a container `backend` to a local writer must fail, never write
 * there. No database, no media root (test_db_marker_tripwire EXEMPT_WRITERS).
 */

import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import type { Subprocess } from 'bun';
import { apacheBinary, sh } from '../../scripts/lib/web_server_harness.ts';
import type { HostPlanCtx } from '../../src/core/install/host/contract.ts';
import { APACHE_EMPTY_ROOT } from '../../src/core/install/host/web/apache.ts';
import {
	type ApacheBackend,
	backendFiles,
	backendRuntimeDir,
	renderApacheBackend,
	renderBackendSecret,
	renderFrontendSecret,
} from '../../src/core/install/host/web/apache_backend.ts';
import type { SiteInput } from '../../src/core/install/host/web/site.ts';

/** The drills' proxy secret (64 hex digits, never a host's). */
export const DRILL_BACKEND_SECRET = 'd1'.repeat(32);

/** The real OS temp roots a drill may write under. */
function tempRoots(): string[] {
	return [...new Set([tmpdir(), '/tmp'].filter(existsSync).map((root) => realpathSync(root)))];
}

/**
 * Refuse (throw, nothing written) a target that is not strictly inside an OS temp root —
 * judged on the real path of its nearest existing ancestor, so a symlink out is refused.
 */
export function assertDrillScratch(door: string, ...targets: string[]): void {
	const roots = tempRoots();
	for (const target of targets) {
		let probe = resolve(target);
		while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
		const real = realpathSync(probe);
		if (!roots.some((root) => real.startsWith(root + sep)))
			throw new Error(
				`${door}: REFUSED '${target}' — not inside the OS temp dir; a backend drill writes only to its caller's scratch. NOTHING WAS WRITTEN.`,
			);
	}
}

/** Replace `from` by `to` — `from` must occur exactly `times` times (default once). */
function swapOnce(text: string, from: string, to: string, times = 1): string {
	const parts = text.split(from);
	if (parts.length !== times + 1)
		throw new Error(`backend drill: "${from}" is not in the render exactly ${times}×`);
	return parts.join(to);
}

/** The types the drills serve (the main conf's list — web_server_harness apacheMainConf). */
const DRILL_TYPES = [
	'TypesConfig /dev/null',
	'AddType image/jpeg .jpg',
	'AddType video/mp4 .mp4',
	'AddType text/vtt .vtt',
	'AddType image/svg+xml .svg',
	'AddType application/xml .xml',
	'AddType text/html .html',
].join('\n');

/** The backend of a local drill: its files in `dir` (the render's rules dir). */
export function localBackend(dir: string, instance: string, port: number): ApacheBackend {
	return {
		instance,
		port,
		files: backendFiles(dir),
		dir,
		moduleDir: sh(['apxs', '-q', 'LIBEXECDIR']).out.trim(),
	};
}

/**
 * A backend configuration (the render, or the shipped reference made to name
 * `backend`'s files) made runnable as the caller: the six swaps of the header,
 * each EXACTLY once — the empty document root once per vhost (work + publication).
 */
export function runnableBackendConf(conf: string, backend: ApacheBackend): string {
	const run = join(backend.dir, 'run');
	const empty = join(backend.dir, 'empty');
	assertDrillScratch('runnableBackendConf', run, empty);
	mkdirSync(run, { recursive: true });
	mkdirSync(empty, { recursive: true });
	const runtime = backendRuntimeDir(backend.instance);
	let out = conf;
	out = swapOnce(out, `DefaultRuntimeDir ${runtime}\n`, `DefaultRuntimeDir ${run}\n`);
	out = swapOnce(out, `PidFile ${runtime}/httpd.pid\n`, `PidFile ${run}/httpd.pid\n`);
	out = swapOnce(out, `Mutex file:${runtime} default\n`, `Mutex file:${run} default\n`);
	out = swapOnce(out, 'TypesConfig /etc/mime.types\n', `${DRILL_TYPES}\n`);
	out = swapOnce(out, `\tDocumentRoot ${APACHE_EMPTY_ROOT}\n`, `\tDocumentRoot ${empty}\n`, 2);
	return swapOnce(
		out,
		'ErrorLog syslog:daemon\n',
		`ErrorLog ${join(backend.dir, 'backend_error.log')}\n`,
	);
}

/** Write `conf` (already runnable) and both drill secret includes, and start the backend. */
export function spawnApacheBackend(conf: string, backend: ApacheBackend): Subprocess {
	const { files } = backend;
	assertDrillScratch('spawnApacheBackend', files.conf, files.frontendSecret, files.backendSecret);
	writeFileSync(backend.files.conf, conf);
	writeFileSync(backend.files.frontendSecret, renderFrontendSecret(DRILL_BACKEND_SECRET));
	writeFileSync(backend.files.backendSecret, renderBackendSecret(DRILL_BACKEND_SECRET));
	return Bun.spawn([apacheBinary(), '-f', backend.files.conf, '-DFOREGROUND'], {
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	});
}

/**
 * The backend's render, runnable (six lines swapped — see the header), with
 * both secret includes in `backend.dir`, started. The caller writes the host
 * site with `renderApacheSite(input, backend)` and stops the process.
 */
export function startLocalApacheBackend(input: SiteInput, backend: ApacheBackend): Subprocess {
	return spawnApacheBackend(
		runnableBackendConf(renderApacheBackend(input, backend), backend),
		backend,
	);
}

/** Wait until the backend accepts connections (it answers 403 without the secret). */
export async function waitBackend(backend: ApacheBackend, server: Subprocess): Promise<void> {
	for (let i = 0; i < 100; i++) {
		if (server.exitCode !== null)
			throw new Error(
				`the drill's Apache backend exited ${server.exitCode}: ${await new Response(server.stderr as ReadableStream).text()}`,
			);
		try {
			await fetch(`http://127.0.0.1:${backend.port}/`);
			return;
		} catch {
			await Bun.sleep(50);
		}
	}
	throw new Error(`the drill's Apache backend never answered on 127.0.0.1:${backend.port}`);
}

/**
 * The dedalo-ci image's lines: copy the UNCHANGED render and both includes
 * (written to the mounted `/t` as backend.conf / frontend_secret.conf /
 * backend_secret.conf by `containerBackendFiles`) into the rules dir, make the
 * runtime dir as systemd would, start the backend as www-data.
 */
export function containerApacheBackend(ctx: HostPlanCtx, backend: ApacheBackend): string[] {
	const runtime = backendRuntimeDir(backend.instance);
	return [
		`mkdir -p ${backend.dir}`,
		`cp /t/backend.conf ${backend.files.conf}`,
		`cp /t/frontend_secret.conf ${backend.files.frontendSecret}`,
		`cp /t/backend_secret.conf ${backend.files.backendSecret}`,
		`chmod 0644 ${backend.files.backendSecret}`,
		`install -d -o www-data -g www-data -m 0755 ${runtime}`,
		`runuser -u www-data -- ${ctx.row.web.apache.backend?.httpd ?? '/usr/sbin/apache2'} -f ${backend.files.conf} -k start`,
	];
}

/** The files `containerApacheBackend` copies, written into the mounted dir. */
export function containerBackendFiles(dir: string, input: SiteInput, backend: ApacheBackend): void {
	assertDrillScratch('containerBackendFiles', dir);
	writeFileSync(join(dir, 'backend.conf'), renderApacheBackend(input, backend));
	writeFileSync(join(dir, 'frontend_secret.conf'), renderFrontendSecret(DRILL_BACKEND_SECRET));
	writeFileSync(join(dir, 'backend_secret.conf'), renderBackendSecret(DRILL_BACKEND_SECRET));
}

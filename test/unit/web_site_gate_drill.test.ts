/**
 * THE INSTALLER'S SITE, SERVED BY A REAL nginx AND A REAL Apache, DOES WHAT IT
 * SAYS (RCY-057, RCY-058, owner ruling RCX-245 2026-12-10).
 *
 * Each server runs the installer's OWN render (renderNginxSite / renderApacheSite
 * — never a typed copy) over a scratch media tree, with the media-rule copies
 * made the way the host step makes them: deploy/dedalo-media-rules.sh run over
 * the engine's generated files. A fake engine answers on the site's unix socket
 * with a marker Content-Security-Policy.
 *
 *   (a) THE APP PAGE IS THE ENGINE'S (RCY-057): /dedalo/core/page/ and every
 *       HTML document reach the engine and carry ITS Content-Security-Policy; a
 *       client asset (js) is still the web server's, from the client tree.
 *   (b) THE GATE IS ROOT'S COPY (private mode): anonymous media 404, the auth
 *       cookie with its marker 200 — through the INCLUDED copy.
 *   (c) Apache: a planted .htaccess in the media tree is NEVER READ
 *       (AllowOverride None): `RewriteEngine Off`, `Require all granted`,
 *       `Options +Indexes` change nothing; the gate still refuses.
 *   (d) THE SITE NEVER DEPENDS ON THE MODE (RCY-058): with no generated file
 *       yet (before the engine's first boot), the script's OFF render is included and the
 *       site serves the media open — the same site file, a copy refresh away
 *       from (b).
 *   (g) Apache, owner ruling E4: the host site proxies to the instance's OWN
 *       backend (renderApacheBackend, run by test/helpers/apache_backend_drill.ts),
 *       which every leg above goes through; its loopback port refuses (403) any
 *       request without the host's secret, and the engine sees the client's own
 *       address (a forged X-Forwarded-For dropped), never the secret.
 *   (h) Apache, owner pick (a) 2026-12-13 — a one-machine publication host in
 *       `shared` mode: the backend's SECOND vhost answers only the reserved Host
 *       (PUBLICATION_MEDIA_HOST) the publication vhost sets, with no secret, and
 *       serves the publication agent's pushed include (the engine's
 *       buildPublicationHostApacheConf, Rule B only): a published file 200, an
 *       unpublished one 404 even with a live work media cookie (Rule A never
 *       honoured there), the marker store 404, nothing else served, the engine
 *       never reached. Without the include that Host serves no media at all.
 *   (i) THE WHOLE ONE-MACHINE TOPOLOGY: the publication site served by a third
 *       Apache from the publication agent's OWN render of its web include
 *       (apacheWebInclude over a layout derived with `media.backend`) — its
 *       media proxied to the backend under the reserved Host: published 200,
 *       unpublished 404 (with or without a work cookie), a client's own Host
 *       header changes nothing.
 *
 * Only the bind is edited: `listen [::]:…` lines are dropped (a CI container may
 * have no IPv6), and Apache's Listen comes from the harness's main conf. nginx and
 * Apache are REQUIRED on Linux (the CI image ships both): missing → RED, named.
 * Elsewhere a missing server is a skip with its reason.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { derive } from '../../publication/host_agent/src/provision/layout.ts';
import {
	apacheWebInclude,
	MEDIA_RULES_FILE_PREFIX,
} from '../../publication/host_agent/src/provision/render/web_include.ts';
import {
	apacheBinary,
	apacheMainConf,
	freePort,
	sh,
} from '../../scripts/lib/web_server_harness.ts';
import { MEDIA_RULES_SCRIPT } from '../../scripts/media_rules_templates.ts';
import { instancePaths } from '../../src/core/install/host/layout.ts';
import { dropinStamp } from '../../src/core/install/host/systemd/render.ts';
import { apacheMediaRules, renderApacheSite } from '../../src/core/install/host/web/apache.ts';
import {
	type ApacheBackend,
	BACKEND_SECRET_HEADER,
	backendFiles,
	PUBLICATION_MEDIA_HOST,
	renderApacheBackend,
	renderBackendSecret,
	renderFrontendSecret,
} from '../../src/core/install/host/web/apache_backend.ts';
import { DEFAULT_BODY_CAPS } from '../../src/core/install/host/web/body_limits.ts';
import { productionMediaRules, renderNginxSite } from '../../src/core/install/host/web/nginx.ts';
import type { SiteInput } from '../../src/core/install/host/web/site.ts';
import type { InstallAnswers } from '../../src/core/install/install_plan.ts';
import { buildHtaccess, buildNginxConf, buildNginxMap } from '../../src/core/media/protection.ts';
import { buildPublicationHostApacheConf } from '../../src/core/media/publication_host_rules.ts';
import {
	SVG_ENVELOPE_CSP,
	SVG_QUARANTINE_CSP,
	SVG_QUARANTINE_DISPOSITION,
} from '../../src/core/media/svg_safety.ts';
import {
	assertDrillScratch,
	containerBackendFiles,
	DRILL_BACKEND_SECRET,
	localBackend,
	runnableBackendConf,
	spawnApacheBackend,
	startLocalApacheBackend,
	waitBackend,
} from '../helpers/apache_backend_drill.ts';
import { osTmpDir } from '../helpers/scratch_dir.ts';

const LINUX = process.platform === 'linux';
const NGINX =
	Bun.which('nginx') ?? Bun.which('nginx', { PATH: '/usr/sbin:/usr/local/sbin:/opt/homebrew/bin' });
const APXS =
	Bun.which('apxs') ?? Bun.which('apxs', { PATH: '/usr/bin:/usr/sbin:/opt/homebrew/bin' });
const OPENSSL = Bun.which('openssl');

const DIR = mkdtempSync(join(tmpdir(), 'zz-web-gate-'));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

const HOST = 'localhost';
const ENGINE_CSP = "default-src 'none'; script-src 'self' 'sha256-ZZGATEDRILL'";
const AUTH = 'a'.repeat(128);

/** The configured root the generator names in its marker probes (swapped for the scratch one). */
const generatorRoot = /if \(!?-f (\S+)\/\.publication\//.exec(buildNginxConf('private'))?.[1] ?? '';

/** The paths the fake engine has SEEN (a request reached it), in order. */
const seen: string[] = [];
/** The X-Forwarded-For each request reached it with (the engine keys throttle and audit on it). */
const forwardedFor: (string | null)[] = [];
/** The proxy-secret header each request reached it with (Apache: the backend drops it — E4). */
const secretSeen: (string | null)[] = [];

/**
 * A fake engine on a short unix socket: every answer names its path and carries
 * ENGINE_CSP. A POST is answered on its headers alone (404, the body never read) —
 * the engine's own early refusal of an anonymous body.
 */
function fakeEngine(): { socket: string; down: () => void; up: () => void; stop: () => void } {
	// a fresh 0700 dir under /tmp (a unix socket path is capped at 104 bytes on macOS),
	// never a predictable name (predictable_tmp_tripwire)
	const socket = join(mkdtempSync('/tmp/zzgate-'), 'e.sock');
	let server = serveEngine(socket);
	const down = () => {
		server.stop(true);
		rmSync(socket, { force: true });
	};
	return {
		socket,
		down,
		up: () => {
			server = serveEngine(socket);
		},
		stop: () => {
			down();
			rmSync(dirname(socket), { recursive: true, force: true });
		},
	};
}

/** The fake engine's own server (fakeEngine). */
function serveEngine(socket: string) {
	return Bun.serve({
		unix: socket,
		fetch: (request) => {
			seen.push(new URL(request.url).pathname);
			forwardedFor.push(request.headers.get('x-forwarded-for'));
			secretSeen.push(request.headers.get(BACKEND_SECRET_HEADER));
			if (request.method === 'POST') return new Response('REFUSED', { status: 404 });
			if (new URL(request.url).pathname.endsWith(SLOW_HTML)) return slowHtml();
			return new Response(`ENGINE:${new URL(request.url).pathname}`, {
				headers: { 'Content-Security-Policy': ENGINE_CSP, 'Content-Type': 'text/html' },
			});
		},
	});
}

/** (l) the file name the fake engine answers in two parts, SLOW_HTML_HOLD_MS apart. */
const SLOW_HTML = '/slow.html';
const SLOW_HTML_HOLD_MS = 3000;

/** (l) an HTML answer whose first part arrives at once and its rest SLOW_HTML_HOLD_MS later. */
function slowHtml(): Response {
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			controller.enqueue(new TextEncoder().encode('FIRST\n'));
			await Bun.sleep(SLOW_HTML_HOLD_MS);
			controller.enqueue(new TextEncoder().encode('REST\n'));
			controller.close();
		},
	});
	return new Response(body, {
		headers: { 'Content-Security-Policy': ENGINE_CSP, 'Content-Type': 'text/html' },
	});
}

/** (l) how long the first byte of `path` takes through the site, and the whole body. */
async function firstByte(port: number, path: string): Promise<{ ms: number; text: string }> {
	const started = performance.now();
	const response = await fetch(`https://127.0.0.1:${port}${path}`, {
		headers: { Host: HOST },
		tls: { rejectUnauthorized: false },
	});
	const reader = (response.body as ReadableStream<Uint8Array>).getReader();
	const first = await reader.read();
	const ms = performance.now() - started;
	let text = new TextDecoder().decode(first.value);
	for (let part = await reader.read(); !part.done; part = await reader.read()) {
		text += new TextDecoder().decode(part.value);
	}
	return { ms, text };
}

/**
 * (l) RCZ-119: an export artifact named `*.html` is answered by the artifact location —
 * unbuffered, its first part through at once — never by the HTML-document regex, which
 * buffers (the CONTROL: the same slow answer on an engine page waits for its end).
 */
async function artifactLegs(port: number): Promise<void> {
	const artifact = await firstByte(port, `/dedalo/export/artifact/exp_1${SLOW_HTML}`);
	expect(artifact.text).toBe('FIRST\nREST\n');
	expect(artifact.ms).toBeLessThan(SLOW_HTML_HOLD_MS / 2);
	const page = await firstByte(port, `/dedalo/core/page${SLOW_HTML}`);
	expect(page.text).toBe('FIRST\nREST\n');
	expect(page.ms).toBeGreaterThan(SLOW_HTML_HOLD_MS * 0.8);
}

/**
 * (n) RDA-067: whatever route it asks, the engine reads the address nginx saw, never the
 * client's own header — the last entry is the hop the engine trusts (TRUSTED_PROXY_HOPS 1).
 */
async function addressLegs(port: number): Promise<void> {
	for (const path of [
		'/health',
		'/api/v1/json',
		'/dedalo/tools/tool_export/index.js',
		'/dedalo/export/artifact/exp_1/data.csv',
		'/dedalo/core/page/',
	]) {
		const before = forwardedFor.length;
		const response = await fetch(`https://127.0.0.1:${port}${path}`, {
			headers: { Host: HOST, 'X-Forwarded-For': '203.0.113.9' },
			tls: { rejectUnauthorized: false },
		});
		await response.text();
		expect(forwardedFor.length, path).toBe(before + 1);
		expect(forwardedFor.at(-1)?.split(',').at(-1)?.trim(), path).toBe('127.0.0.1');
	}
}

/** The scratch trees: media (one jpg, the auth marker) and the client publish dir. */
function scratchTrees(root: string): { media: string; publish: string } {
	const media = join(root, 'www', 'dedalo', 'media');
	mkdirSync(join(media, 'image', 'thumb'), { recursive: true });
	writeFileSync(join(media, 'image', 'thumb', 'real.jpg'), 'REAL-MEDIA');
	mkdirSync(join(media, '.publication', 'auth'), { recursive: true });
	writeFileSync(join(media, '.publication', 'auth', AUTH), '');
	const publish = join(root, 'client');
	mkdirSync(join(publish, 'dedalo', 'core', 'page', 'js'), { recursive: true });
	writeFileSync(join(publish, 'dedalo', 'core', 'page', 'index.html'), 'STATIC-PAGE');
	writeFileSync(join(publish, 'dedalo', 'core', 'page', 'js', 'main.js'), 'CLIENT-JS');
	return { media, publish };
}

/** The engine's generated files for `mode` in the media root (none for 'absent'). */
function generate(media: string, mode: 'private' | 'absent'): void {
	if (mode === 'absent') return;
	const at = (text: string) => text.split(generatorRoot).join(media);
	writeFileSync(join(media, 'dedalo_media_protection.nginx.conf'), at(buildNginxConf('private')));
	writeFileSync(join(media, 'dedalo_media_protection_map.nginx.conf'), buildNginxMap());
	writeFileSync(join(media, '.htaccess'), at(buildHtaccess('private')));
}

/** Root's copies, made by the script exactly as the host step runs it. */
function copyRules(media: string, dest: string, apache: boolean): void {
	const run = sh([
		'sh',
		MEDIA_RULES_SCRIPT,
		'--source',
		media,
		'--dest',
		dest,
		'--media-dir',
		'media',
		...(apache ? ['--apache'] : []),
	]);
	if (run.code !== 0) throw new Error(`dedalo-media-rules.sh: ${run.out}`);
}

function certificate(root: string): { fullchain: string; key: string } {
	const cert = { fullchain: join(root, 'cert.pem'), key: join(root, 'key.pem') };
	const made = sh([
		OPENSSL as string,
		'req',
		'-x509',
		'-newkey',
		'rsa:2048',
		'-nodes',
		'-days',
		'1',
		'-subj',
		`/CN=${HOST}`,
		'-keyout',
		cert.key,
		'-out',
		cert.fullchain,
	]);
	if (made.code !== 0) throw new Error(`openssl: ${made.out}`);
	return cert;
}

/** The site input of one scratch instance (`apache` picks the rules the site includes). */
function siteInput(
	root: string,
	httpsPort: number,
	socket: string,
	apache: boolean,
	mode: 'private' | 'absent',
): SiteInput {
	const { media, publish } = scratchTrees(root);
	mkdirSync(join(root, 'log'), { recursive: true });
	const answers = {
		instance: 'zzgate',
		install_dir: join(root, 'home'),
		service_user: 'ded_zzgate',
		service_group: 'ded_zzgate',
		media_path: media,
		unix_socket: socket,
		backup_dir: join(root, 'backups'),
		backup_site_builder: false,
		server_name: HOST,
		http_port: String(freePort()),
		https_port: String(httpsPort),
		media_access_mode: mode === 'private' ? 'private' : 'false',
		tls_mode: 'files',
		tls_extra_names: '',
	} as unknown as InstallAnswers;
	generate(media, mode);
	const rulesDir = join(root, 'rules');
	copyRules(media, rulesDir, apache);
	const production = productionMediaRules('zzgate');
	const rules = apache
		? apacheMediaRules(rulesDir)
		: {
				...production,
				server: join(rulesDir, 'media_protection.conf'),
				map: join(rulesDir, 'media_protection_map.conf'),
			};
	return {
		paths: {
			...instancePaths(answers, '1.4.5', 'ded_zzgate'),
			clientRoot: join(publish, 'dedalo'),
		},
		answers,
		stamp: dropinStamp('zzgate', `sha256:${'ab'.repeat(32)}`),
		cert: certificate(root),
		acme: false,
		logDir: join(root, 'log'),
		mediaRules: rules,
		bodyCaps: DEFAULT_BODY_CAPS,
	};
}

interface Answer {
	status: number;
	body: string;
	csp: string | null;
}

async function get(port: number, path: string, cookie?: string): Promise<Answer> {
	const response = await fetch(`https://127.0.0.1:${port}${path}`, {
		headers: { Host: HOST, ...(cookie === undefined ? {} : { Cookie: cookie }) },
		tls: { rejectUnauthorized: false },
		redirect: 'manual',
	});
	return {
		status: response.status,
		body: await response.text(),
		csp: response.headers.get('content-security-policy'),
	};
}

async function waitTls(
	port: number,
	server: Bun.Subprocess<'ignore', 'pipe', 'pipe'>,
	log: string,
): Promise<void> {
	for (let attempt = 0; attempt < 60; attempt++) {
		if (server.exitCode !== null) break;
		try {
			await get(port, '/health');
			return;
		} catch {
			await Bun.sleep(100);
		}
	}
	server.kill('SIGKILL');
	const said = `${await new Response(server.stderr).text()}${await Bun.file(log)
		.text()
		.catch(() => '')}`;
	throw new Error(`nothing answered TLS on 127.0.0.1:${port}: ${said.slice(-2000)}`);
}

/** (a): the page and every HTML document reach the engine; a js asset does not. */
async function pageLegs(port: number): Promise<void> {
	for (const path of ['/dedalo/core/page/', '/dedalo/core/page/index.html', '/dedalo/x/y.htm']) {
		const page = await get(port, path);
		expect({ path, status: page.status, body: page.body }).toEqual({
			path,
			status: 200,
			body: `ENGINE:${path}`,
		});
		expect(page.csp).toBe(ENGINE_CSP);
	}
	const js = await get(port, '/dedalo/core/page/js/main.js');
	expect({ status: js.status, body: js.body }).toEqual({ status: 200, body: 'CLIENT-JS' });
}

/** (b): the included copy gates the media. */
async function gateLegs(port: number): Promise<void> {
	const path = '/dedalo/media/image/thumb/real.jpg';
	expect((await get(port, path)).status).toBe(404);
	expect(await get(port, path, `dedalo_media_auth=${AUTH}`)).toMatchObject({
		status: 200,
		body: 'REAL-MEDIA',
	});
}

/** (d): the OFF copy serves the media open. */
async function openLegs(port: number): Promise<void> {
	expect(await get(port, '/dedalo/media/image/thumb/real.jpg')).toMatchObject({
		status: 200,
		body: 'REAL-MEDIA',
	});
}

/**
 * (e) RCY-427: a flood with a client-chosen header (`Content-Range`, the key the
 * pre-fix zones read) is still counted against the source address: of SENT, past
 * the API burst (40), some are refused (503) by nginx — at least the share the
 * measured elapsed time cannot admit (the pre-fix shape refused none).
 */
/** Requests sent: past the burst (40) + 20 r/s for ~8 s, so a loaded runner still
 * sees refusals (round 2 #19), and the bound below is derived from the time. */
const SENT = 200;
/** In flight at once, below the kernel's accept queue: `listen` carries no backlog,
 * so nginx gets the OS default — macOS kern.ipc.somaxconn = 128 — and a 200-SYN
 * burst had its excess RESET before nginx saw it (ECONNRESET, no HTTP answer: 2 runs
 * in 3 red). 100 lanes also keep the proxied pairs (client + upstream = 200) inside
 * the drill nginx's worker_connections 512. Still 2.5x the burst at once. */
const LANES = 100;
/** A connection-level failure carries no limiter verdict (limit_req answers with a
 * 503 over HTTP): it is retried after a backoff that lets the queue drain (25 ms
 * doubling, ~3 s in all), never counted, and bounded so a broken listener still goes
 * red. The wait is inside the measured time, so the derived bound only loosens. */
const RECONNECTS = 7;

/** (e) the client header the pre-fix zone keyed on (RCY-427). */
const CONTENT_RANGE_FLOOD: Record<string, string> = { 'Content-Range': 'bytes 0-0/1' };

async function oneAnswer(
	port: number,
	flood: Record<string, string>,
): Promise<{ status: number; resets: number }> {
	for (let resets = 0; ; resets++) {
		try {
			const response = await fetch(`https://127.0.0.1:${port}/api/v1/json`, {
				method: 'GET',
				headers: { Host: HOST, ...flood },
				tls: { rejectUnauthorized: false },
			});
			await response.arrayBuffer();
			return { status: response.status, resets };
		} catch (failure) {
			if (resets >= RECONNECTS) throw failure;
			await Bun.sleep(25 * 2 ** resets);
		}
	}
}

function rateLegs(port: number): Promise<void> {
	return floodLegs(port, CONTENT_RANGE_FLOOD);
}

/**
 * (e2) RCZ-148: a Content-Type case the engine does NOT take as an upload (it matches
 * `multipart/form-data` case-sensitively and dispatches anything else as a JSON request)
 * stays in the API zone — the proxy's split is the same predicate, never a 5x allowance
 * for a request the engine serves as an ordinary RQO.
 */
function mixedCaseUploadLegs(port: number): Promise<void> {
	return floodLegs(port, { 'Content-Type': 'Multipart/Form-Data; boundary=x' });
}

async function floodLegs(port: number, flood: Record<string, string>): Promise<void> {
	const started = performance.now();
	const answers: number[] = [];
	let resets = 0;
	let next = 0;
	await Promise.all(
		Array.from({ length: LANES }, async () => {
			while (next < SENT) {
				next++;
				const answer = await oneAnswer(port, flood);
				answers.push(answer.status);
				resets += answer.resets;
			}
		}),
	);
	const seconds = (performance.now() - started) / 1000;
	expect(answers.length).toBe(SENT);
	const refused = answers.filter((status) => status === 503).length;
	const report = `refused ${refused} of ${SENT} in ${seconds.toFixed(2)} s (${resets} resets retried)`;
	// What tells the two shapes apart: the pre-fix zone never limited a Content-Range
	// request, so it refused NONE; a mixed-case multipart request was rated in the upload
	// zone (100r/s, burst 100), which admits the whole flood. The bound is derived from the measured time (rate
	// 20r/s + burst 40 nodelay, web/nginx.ts), never a fixed share a slow runner misses.
	expect(refused, report).toBeGreaterThan(0);
	const admitted = 41 + Math.ceil(20 * seconds) + 5;
	expect(refused, report).toBeGreaterThanOrEqual(Math.max(1, SENT - admitted));
	expect(answers.filter((status) => status === 200).length).toBeGreaterThan(0);
	// every answer is HTTP and one of the two verdicts: nothing else is counted
	expect(answers.filter((status) => status !== 200 && status !== 503)).toEqual([]);
}

/**
 * (f) RCY-197: an anonymous body reaches the engine while it is still being sent
 * — the engine refuses it on its headers before nginx could store it. A body held
 * open until the engine has SEEN the request: buffered, nginx would wait for the
 * end and the engine would see nothing.
 */
async function streamLegs(port: number): Promise<void> {
	for (const [path, type] of [
		['/api/v1/json', 'application/json'],
		['/api/v1/upload', 'multipart/form-data; boundary=zz'],
	] as const) {
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const body = new ReadableStream<Uint8Array>({
			async start(controller) {
				controller.enqueue(new Uint8Array(64 * 1024).fill(0x61));
				await held;
				controller.close();
			},
		});
		const before = seen.length;
		const answer = fetch(`https://127.0.0.1:${port}${path}`, {
			method: 'POST',
			headers: { Host: HOST, 'Content-Type': type },
			body,
			tls: { rejectUnauthorized: false },
		} as RequestInit);
		let reached = false;
		// up to 10 s (round 2 #19): the property only needs the engine to see the request
		// before release(); a buffering nginx never shows it, however long we wait
		for (let attempt = 0; attempt < 200 && !reached; attempt++) {
			reached = seen.slice(before).includes(path);
			if (!reached) await Bun.sleep(50);
		}
		release();
		const response = await answer.catch(() => null);
		await response?.arrayBuffer().catch(() => null);
		expect({ path, reachedWhileSending: reached }).toEqual({ path, reachedWhileSending: true });
	}
}

async function withNginx(
	mode: 'private' | 'absent',
	legs: (port: number) => Promise<void>,
): Promise<void> {
	const root = mkdtempSync(join(DIR, 'nginx_'));
	const port = freePort();
	const engine = fakeEngine();
	const input = siteInput(root, port, engine.socket, false, mode);
	const site = renderNginxSite(input)
		.split('\n')
		.filter((line) => !/^\s*listen \[::\]/.test(line))
		.join('\n');
	writeFileSync(join(root, 'site.conf'), site);
	const tmp = join(root, 'nginx_tmp');
	mkdirSync(tmp);
	writeFileSync(
		join(root, 'nginx.conf'),
		[
			'daemon off;',
			`pid ${root}/nginx.pid;`,
			`error_log ${root}/nginx_error.log warn;`,
			'events { worker_connections 512; }',
			'http {',
			'\taccess_log off;',
			...['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'].map(
				(t) => `\t${t}_temp_path ${tmp}/${t};`,
			),
			'\ttypes { image/jpeg jpg; text/html html; application/javascript js; }',
			`\tinclude ${input.mediaRules?.map};`,
			`\tinclude ${root}/site.conf;`,
			'}',
			'',
		].join('\n'),
	);
	const server = Bun.spawn([NGINX as string, '-p', root, '-c', join(root, 'nginx.conf')], {
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	});
	try {
		await waitTls(port, server, join(root, 'nginx_error.log'));
		await legs(port);
	} finally {
		server.kill('SIGQUIT');
		await server.exited;
		engine.stop();
	}
}

/** The shipped trial confs (docker-compose.simple.yml): the plain-HTTP one, run as shipped. */
const TRIAL_CONF = join(import.meta.dir, '..', '..', 'deploy', 'nginx.simple.conf');

/** One swap of the shipped trial conf for the drill's scratch (refused when it is not there once). */
function trialSwap(text: string, from: string, to: string): string {
	expect(text.split(from).length - 1, from).toBe(1);
	return text.replace(from, to);
}

/**
 * The SHIPPED trial conf on a real nginx (RCZ-154) — only its addresses moved to the
 * scratch: the port, the media root (the rules' `alias`), the engine socket. Its media trees:
 * an uploader's SVG, the server-generated envelope, a planted HTML document.
 */
async function withTrialNginx(legs: (port: number) => Promise<void>): Promise<void> {
	const root = mkdtempSync(join(DIR, 'trial_'));
	const port = freePort();
	const engine = fakeEngine();
	const media = join(root, 'srv', 'dedalo', 'media');
	mkdirSync(join(media, 'svg', 'web'), { recursive: true });
	mkdirSync(join(media, 'image', 'svg', '0'), { recursive: true });
	mkdirSync(join(media, 'pdf', 'web'), { recursive: true });
	writeFileSync(join(media, 'svg', 'web', 'evil.svg'), '<svg><script>alert(1)</script></svg>');
	writeFileSync(join(media, 'image', 'svg', '0', 'env.svg'), '<svg/>');
	writeFileSync(join(media, 'pdf', 'web', 'page.html'), '<script>alert(1)</script>');
	let site = readFileSync(TRIAL_CONF, 'utf8');
	site = trialSwap(site, '\tlisten 80;\n', `\tlisten 127.0.0.1:${port};\n`);
	site = trialSwap(site, '\tlisten [::]:80;\n', '');
	site = trialSwap(site, 'alias "/srv/dedalo/media/";', `alias "${media}/";`);
	site = trialSwap(
		site,
		'server unix:/run/dedalo/dedalo_ts.sock;',
		`server unix:${engine.socket};`,
	);
	writeFileSync(join(root, 'site.conf'), site);
	const tmp = join(root, 'nginx_tmp');
	mkdirSync(tmp);
	writeFileSync(
		join(root, 'nginx.conf'),
		[
			'daemon off;',
			`pid ${root}/nginx.pid;`,
			`error_log ${root}/nginx_error.log warn;`,
			'events { worker_connections 512; }',
			'http {',
			'\taccess_log off;',
			...['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'].map(
				(t) => `\t${t}_temp_path ${tmp}/${t};`,
			),
			'\ttypes { image/svg+xml svg; text/html html; }',
			`\tinclude ${root}/site.conf;`,
			'}',
			'',
		].join('\n'),
	);
	const server = Bun.spawn([NGINX as string, '-p', root, '-c', join(root, 'nginx.conf')], {
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	});
	try {
		for (let attempt = 0; ; attempt++) {
			if (server.exitCode !== null || attempt >= 60) {
				throw new Error(
					`the trial conf did not serve: ${await new Response(server.stderr).text()}`,
				);
			}
			const up = await fetch(`http://127.0.0.1:${port}/health`).then(
				() => true,
				() => false,
			);
			if (up) break;
			await Bun.sleep(100);
		}
		await legs(port);
	} finally {
		server.kill('SIGQUIT');
		await server.exited;
		engine.stop();
	}
}

/**
 * (m) RCZ-154: the trial stack serves media with no ACCESS gate (its stated trade), never
 * an uploader's SVG inline on the application's origin: a download in an opaque origin
 * (MEDIA-03, svg_safety.ts); the server-generated envelope inline with script blocked; an
 * active document under the media root never served.
 */
async function trialMediaLegs(port: number): Promise<void> {
	const evil = await fetch(`http://127.0.0.1:${port}/dedalo/media/svg/web/evil.svg`);
	await evil.text();
	expect(evil.status).toBe(200);
	expect(evil.headers.get('content-disposition')).toBe(SVG_QUARANTINE_DISPOSITION);
	expect(evil.headers.get('content-security-policy')).toBe(SVG_QUARANTINE_CSP);
	const envelope = await fetch(`http://127.0.0.1:${port}/dedalo/media/image/svg/0/env.svg`);
	await envelope.text();
	expect(envelope.status).toBe(200);
	expect(envelope.headers.get('content-disposition')).toBeNull();
	expect(envelope.headers.get('content-security-policy')).toBe(SVG_ENVELOPE_CSP);
	const page = await fetch(`http://127.0.0.1:${port}/dedalo/media/pdf/web/page.html`);
	await page.text();
	expect(page.status).toBe(404);
}

/** What a leg may stop and start behind the site (o), and the site's plain-HTTP port (p). */
interface ApacheDrill {
	engine: ReturnType<typeof fakeEngine>;
	/** Stop / start the instance's backend httpd (as `systemctl restart dedalo-web@<i>` does). */
	backendDown: () => Promise<void>;
	backendUp: () => Promise<void>;
	httpPort: string;
}

async function withApache(
	mode: 'private' | 'absent',
	legs: (port: number, backendPort: number, drill: ApacheDrill) => Promise<void>,
	plant?: (media: string) => void,
	beforeBackend?: (backend: ApacheBackend, media: string) => void,
): Promise<void> {
	const root = mkdtempSync(join(DIR, 'apache_'));
	mkdirSync(join(root, 'www'), { recursive: true });
	const port = freePort();
	const engine = fakeEngine();
	const input = siteInput(root, port, engine.socket, true, mode);
	plant?.(input.paths.media);
	// the instance's own backend (owner ruling E4): the host site proxies everything to it
	// its rules dir named like the installer's (`<os rulesDir>/<instance>`, os_support.ts)
	const backend = localBackend(
		join(root, 'backend', input.paths.instance),
		input.paths.instance,
		freePort(),
	);
	mkdirSync(backend.dir, { recursive: true });
	beforeBackend?.(backend, input.paths.media);
	let backendServer = startLocalApacheBackend(input, backend);
	writeFileSync(
		join(root, 'site.conf'),
		`Listen 127.0.0.1:${input.answers.http_port}\n${renderApacheSite(input, backend)}`,
	);
	writeFileSync(
		join(root, 'httpd.conf'),
		apacheMainConf(root, port, join(root, 'site.conf'), true, {
			modules: ['ssl', 'proxy', 'proxy_http', 'log_config'],
		}),
	);
	const server = Bun.spawn(
		[apacheBinary(), '-d', root, '-f', join(root, 'httpd.conf'), '-DFOREGROUND'],
		{ stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
	);
	try {
		await waitBackend(backend, backendServer);
		await waitTls(port, server, join(root, 'httpd_error.log'));
		await legs(port, backend.port, {
			engine,
			httpPort: input.answers.http_port,
			backendDown: async () => {
				backendServer.kill('SIGTERM');
				await backendServer.exited;
			},
			backendUp: async () => {
				backendServer = startLocalApacheBackend(input, backend);
				await waitBackend(backend, backendServer);
			},
		});
	} finally {
		server.kill('SIGTERM');
		backendServer.kill('SIGTERM');
		await Promise.all([server.exited, backendServer.exited]);
		engine.stop();
	}
}

/**
 * (g) E4: the backend's loopback port is not a door — without the host's secret
 * every route is refused (403) and nothing reaches the engine; a forged
 * X-Forwarded-For from a loopback client reaches the engine as the client's
 * own address only; the secret never reaches the engine.
 */
async function backendLegs(port: number, backendPort: number): Promise<void> {
	const before = seen.length;
	for (const path of ['/dedalo/core/page/', '/api/v1/json', '/dedalo/media/image/thumb/real.jpg']) {
		const direct = await fetch(`http://127.0.0.1:${backendPort}${path}`, {
			headers: { Host: HOST, Cookie: `dedalo_media_auth=${AUTH}` },
			redirect: 'manual',
		});
		expect({ path, status: direct.status }).toEqual({ path, status: 403 });
		await direct.text();
	}
	const wrong = await fetch(`http://127.0.0.1:${backendPort}/dedalo/core/page/`, {
		headers: { Host: HOST, [BACKEND_SECRET_HEADER]: 'e'.repeat(64) },
		redirect: 'manual',
	});
	expect(wrong.status).toBe(403);
	await wrong.text();
	expect(seen.length).toBe(before);
	const forged = await fetch(`https://127.0.0.1:${port}/dedalo/core/page/`, {
		headers: { Host: HOST, 'X-Forwarded-For': '203.0.113.66' },
		tls: { rejectUnauthorized: false },
	});
	expect(await forged.text()).toBe('ENGINE:/dedalo/core/page/');
	expect(forwardedFor.at(-1)).toBe('127.0.0.1');
	expect(secretSeen.at(-1)).toBeNull();
	// an intranet client as the host's proxy presents it: its own private address reaches
	// the engine (a remoteip TrustedProxy would drop it as "nonsensical" → every LAN user
	// counted as 127.0.0.1)
	for (const client of ['192.168.1.20', '10.0.0.7', '198.51.100.7']) {
		const lan = await fetch(`http://127.0.0.1:${backendPort}/dedalo/core/page/`, {
			headers: {
				Host: HOST,
				'X-Forwarded-For': client,
				[BACKEND_SECRET_HEADER]: DRILL_BACKEND_SECRET,
			},
		});
		expect(await lan.text()).toBe('ENGINE:/dedalo/core/page/');
		expect({ client, seen: forwardedFor.at(-1) }).toEqual({ client, seen: client });
	}
}

/** (o) one request through the whole site. */
async function siteStatus(port: number, path: string): Promise<number> {
	const answer = await fetch(`https://127.0.0.1:${port}${path}`, {
		headers: { Host: HOST },
		redirect: 'manual',
		tls: { rejectUnauthorized: false },
	});
	await answer.text();
	return answer.status;
}

/**
 * (o) RDA-273: a request that meets a stopped engine (or a stopped backend) is refused, and
 * the FIRST one after the restart is served. mod_proxy's 60 s error state (`retry`) belongs to
 * balancer members: a plain ProxyPass worker is created with IGNORE_ERRORS (measured, 2.4.66).
 */
async function restartLegs(port: number, _backend: number, drill: ApacheDrill): Promise<void> {
	const paths = ['/health', '/api/v1/json', '/dedalo/core/page/'];
	drill.engine.down();
	for (const path of paths) expect(await siteStatus(port, path)).toBe(503);
	drill.engine.up();
	for (const path of paths)
		expect({ path, status: await siteStatus(port, path) }).toEqual({ path, status: 200 });
	await drill.backendDown();
	expect(await siteStatus(port, '/health')).toBe(503);
	await drill.backendUp();
	expect(await siteStatus(port, '/health')).toBe(200);
}

/**
 * (p) RDA-297: on ports other than 80 the Host carries one; the redirect names the site's own
 * https address, never `name:<http port>`.
 */
async function redirectLegs(port: number, _backend: number, drill: ApacheDrill): Promise<void> {
	for (const host of [`${HOST}:${drill.httpPort}`, HOST]) {
		const answer = await fetch(`http://127.0.0.1:${drill.httpPort}/dedalo/?a=b`, {
			headers: { Host: host },
			redirect: 'manual',
		});
		await answer.text();
		expect({ host, status: answer.status, to: answer.headers.get('location') }).toEqual({
			host,
			status: 301,
			to: `https://${HOST}:${port}/dedalo/?a=b`,
		});
	}
}

/** (k) the most a slow-read connection may live on the backend: well under its `Timeout 300`. */
const SLOW_READ_BOUND_MS = 45_000;

/**
 * (k) RCZ-155: a local account that connects to the backend's loopback port and sends its
 * request line one byte at a time never reaches the secret's 403 — the read itself must be
 * bounded (mod_reqtimeout: header 20-40 s at MinRate 500). Measured: the backend closes the
 * stalled connection (a 408, or a plain close) long before `Timeout` (300 s) would.
 */
async function slowReadLegs(_port: number, backendPort: number): Promise<void> {
	const started = Date.now();
	let answer = '';
	const closed = new Promise<number>((resolve) => {
		void Bun.connect({
			hostname: '127.0.0.1',
			port: backendPort,
			socket: {
				open(socket) {
					socket.write('G');
				},
				data(_socket, chunk) {
					answer += chunk.toString();
				},
				close() {
					resolve(Date.now() - started);
				},
				error() {
					resolve(Date.now() - started);
				},
			},
		});
	});
	const held = new Promise<number>((resolve) => setTimeout(() => resolve(-1), SLOW_READ_BOUND_MS));
	const elapsed = await Promise.race([closed, held]);
	expect({ closedWithinBound: elapsed >= 0 }).toEqual({ closedWithinBound: true });
	// the module's header phase, not some earlier refusal: the request line never completed
	expect(elapsed).toBeGreaterThan(10_000);
	expect(answer === '' || answer.startsWith('HTTP/1.1 408')).toBe(true);
}

/** (h) the published and the unpublished file of the publication legs (MEDIA_FILENAME_GRAMMAR). */
const PUBLISHED = '/dedalo/media/image/thumb/test99_test3_7.jpg';
const UNPUBLISHED = '/dedalo/media/image/thumb/test99_test3_8.jpg';

/** (h) a published and an unpublished record's file; the agent's pushed include when `push`. */
function publicationMedia(push: boolean): (backend: ApacheBackend, media: string) => void {
	return (backend, media) => {
		writeFileSync(join(media, 'image', 'thumb', 'test99_test3_7.jpg'), 'PUBLISHED-MEDIA');
		writeFileSync(join(media, 'image', 'thumb', 'test99_test3_8.jpg'), 'UNPUBLISHED-MEDIA');
		mkdirSync(join(media, '.publication', 'pub'), { recursive: true });
		writeFileSync(join(media, '.publication', 'pub', 'test3_7'), '');
		if (!push) return;
		mkdirSync(backend.files.publicationDir);
		writeFileSync(
			backend.files.publicationRules,
			buildPublicationHostApacheConf({ root: media, qualities: ['image/thumb'] }),
		);
	};
}

/** One request to the backend as the publication vhost sends it (the reserved Host, no secret). */
async function asPublication(
	backendPort: number,
	path: string,
	cookie?: string,
): Promise<{ status: number; body: string }> {
	const answer = await fetch(`http://127.0.0.1:${backendPort}${path}`, {
		headers: { Host: PUBLICATION_MEDIA_HOST, ...(cookie ? { Cookie: cookie } : {}) },
		redirect: 'manual',
	});
	return { status: answer.status, body: await answer.text() };
}

/** (h) the publication vhost: Rule B from the pushed include, nothing else. */
async function publicationLegs(_port: number, backendPort: number): Promise<void> {
	const before = seen.length;
	expect(await asPublication(backendPort, PUBLISHED)).toEqual({
		status: 200,
		body: 'PUBLISHED-MEDIA',
	});
	expect((await asPublication(backendPort, UNPUBLISHED)).status).toBe(404);
	// a live work-session media cookie: Rule A is never honoured on the publication site
	expect((await asPublication(backendPort, UNPUBLISHED, `dedalo_media_auth=${AUTH}`)).status).toBe(
		404,
	);
	expect((await asPublication(backendPort, '/dedalo/media/.publication/pub/test3_7')).status).toBe(
		404,
	);
	for (const path of ['/dedalo/core/page/', '/api/v1/json', '/dedalo/core/page/js/main.js'])
		expect({ path, status: (await asPublication(backendPort, path)).status }).toEqual({
			path,
			status: 404,
		});
	expect(seen.length).toBe(before);
}

/** (h) no include pushed yet: the reserved Host serves no media, published or not. */
async function publicationUnpushedLegs(_port: number, backendPort: number): Promise<void> {
	const before = seen.length;
	// with a live work media cookie too: the WORK site's routes never reach this vhost (a
	// main-server Alias/<Directory> would be inherited by it — Rule A then serves everything)
	for (const path of [PUBLISHED, UNPUBLISHED])
		for (const cookie of [undefined, `dedalo_media_auth=${AUTH}`])
			expect({
				path,
				cookie,
				served: (await asPublication(backendPort, path, cookie)).status === 200,
			}).toEqual({ path, cookie, served: false });
	expect(seen.length).toBe(before);
}

/**
 * (i) The publication site of one machine: a plain-HTTP Apache that loads the publication agent's
 * web include, rendered from a layout whose `media.backend` is the drill's backend.
 */
async function withPublicationSite(
	backendPort: number,
	media: string,
	config: string,
	legs: (port: number) => Promise<void>,
): Promise<void> {
	const root = mkdtempSync(join(DIR, 'pubsite_'));
	mkdirSync(join(root, 'www'), { recursive: true });
	const layout = derive({
		instance: 'pubgate',
		listen: { kind: 'unix' },
		agent_user: 'pubgate_agent',
		engine_group: 'pubgate_pubagent',
		agent_dir: join(root, 'agent'),
		web: { server: 'apache', unit: 'apache2' },
		site: { domain: 'pub.example.org', os_family: 'debian' },
		state_root: join(root, 'state'),
		media: {
			mode: 'shared',
			root: media,
			backend: {
				unit: 'dedalo-web@zzgate',
				user: 'dw_zzgate',
				group: 'ded_zzgate',
				port: backendPort,
				config,
				httpd: '/usr/sbin/apache2',
				path: '/dedalo/media',
			},
		},
		bun_bin: join(root, 'bun'),
		v2: {
			unit: 'dedalo-publication-api-v2-pubgate',
			user: 'pubgate_v2',
			group: 'pubgate_v2',
			// RCZ-049: v2 listens on its own unix socket (layout.v2.sockets); no port, and the health
			// url is port-less (http://localhost<path>, sent over that socket).
			health_url: 'http://localhost/health',
		},
	} as never);
	// The agent's rules writer puts its include where the backend loads it: RULES_DIR (rules/apply.ts
	// rulesPaths, gated in the agent's rules_apply) + the include name, as the layout derives them.
	expect(`${layout.envVars.RULES_DIR}/${MEDIA_RULES_FILE_PREFIX}.apache.conf`).toBe(
		backendFiles(dirname(config)).publicationRules,
	);
	const include = join(root, 'web.apache.conf');
	writeFileSync(include, apacheWebInclude(layout));
	const port = freePort();
	writeFileSync(
		join(root, 'httpd.conf'),
		apacheMainConf(root, port, include, true, { modules: ['proxy', 'proxy_http', 'log_config'] }),
	);
	const server = Bun.spawn(
		[apacheBinary(), '-d', root, '-f', join(root, 'httpd.conf'), '-DFOREGROUND'],
		{ stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
	);
	try {
		for (let attempt = 0; ; attempt++) {
			if (server.exitCode !== null || attempt === 60) {
				// A live server's stderr closes only when it exits: stop it first, then read.
				server.kill('SIGKILL');
				await server.exited;
				throw new Error(
					`the publication site did not start: ${await new Response(server.stderr).text()}${await Bun.file(
						join(root, 'httpd_error.log'),
					)
						.text()
						.catch(() => '')}`,
				);
			}
			const up = await fetch(`http://127.0.0.1:${port}/`).catch(() => null);
			if (up !== null) {
				await up.text();
				break;
			}
			await Bun.sleep(100);
		}
		await legs(port);
	} finally {
		server.kill('SIGTERM');
		await server.exited;
	}
}

/** (i) through the publication site: Rule B from the backend, whatever Host the client sends. */
async function publicationSiteLegs(port: number): Promise<void> {
	const at = async (path: string, headers: Record<string, string> = {}) => {
		const answer = await fetch(`http://127.0.0.1:${port}${path}`, { headers, redirect: 'manual' });
		return { status: answer.status, body: await answer.text() };
	};
	expect(await at(PUBLISHED)).toEqual({ status: 200, body: 'PUBLISHED-MEDIA' });
	expect((await at(UNPUBLISHED)).status).toBe(404);
	expect((await at(UNPUBLISHED, { Cookie: `dedalo_media_auth=${AUTH}` })).status).toBe(404);
	// the client's own Host never reaches the backend: the work site's name selects nothing there
	expect((await at(UNPUBLISHED, { Host: HOST, Cookie: `dedalo_media_auth=${AUTH}` })).status).toBe(
		404,
	);
	expect(await at(PUBLISHED, { Host: HOST })).toEqual({ status: 200, body: 'PUBLISHED-MEDIA' });
}

const nginxMissing = NGINX === null || OPENSSL === null;
/** Review C7a R3 #17: a skipped drill names why in its own title (a bare name reads as coverage that ran). */
const skipNote = (missing: boolean, what: string) =>
	missing && !LINUX ? ` (SKIPPED here: ${what} not on PATH, required on Linux only)` : '';
describe.skipIf(nginxMissing && !LINUX)(
	`nginx serves the installer site as it says${skipNote(nginxMissing, 'nginx/openssl')}`,
	() => {
		test('nginx + openssl are present (required on Linux)', () => {
			expect(nginxMissing ? 'nginx/openssl missing on PATH' : 'present').toBe('present');
		});
		test("(a)+(b) private: the page is the engine's, the media gate is the included copy", async () => {
			await withNginx('private', async (port) => {
				await pageLegs(port);
				await gateLegs(port);
			});
		}, 30_000);
		test('(d) no generated rules yet (before the first boot): the same site includes the OFF copy, media open', async () => {
			await withNginx('absent', openLegs);
		}, 30_000);
		test('(e) RCY-427: a client header never moves a request out of the per-address ceiling', async () => {
			await withNginx('absent', rateLegs);
		}, 30_000);
		test('(l) RCZ-119: an `.html` export artifact is streamed by the artifact location, never buffered by the HTML regex', async () => {
			await withNginx('absent', artifactLegs);
		}, 30_000);
		test("(n) RDA-067: every engine route gets the client's address from nginx, never from the client", async () => {
			await withNginx('absent', addressLegs);
		}, 30_000);
		test('(m) RCZ-154: the shipped trial conf serves an uploaded SVG as a download in an opaque origin, never inline', async () => {
			await withTrialNginx(trialMediaLegs);
		}, 30_000);
		test('(e2) RCZ-148: a Content-Type case the engine does not take as an upload stays in the API zone', async () => {
			await withNginx('absent', mixedCaseUploadLegs);
		}, 30_000);
		test('(f) RCY-197: an API body (JSON, multipart) is streamed to the engine, never stored first', async () => {
			await withNginx('absent', streamLegs);
		}, 30_000);
	},
);

const apacheMissing = APXS === null || OPENSSL === null;
describe.skipIf(apacheMissing && !LINUX)(
	`Apache serves the installer site as it says${skipNote(apacheMissing, 'apxs/openssl')}`,
	() => {
		test('apxs (Apache) + openssl are present (required on Linux)', () => {
			expect(apacheMissing ? 'apxs/openssl missing on PATH' : 'present').toBe('present');
		});
		test("(a)+(b) private: the page is the engine's, the media gate is the included copy", async () => {
			await withApache('private', async (port) => {
				await pageLegs(port);
				await gateLegs(port);
			});
		}, 30_000);
		test('(c) a planted .htaccess that would open the media is never read (AllowOverride None)', async () => {
			await withApache('private', gateLegs, (media) => {
				writeFileSync(
					join(media, '.htaccess'),
					'RewriteEngine Off\nRequire all granted\nOptions +Indexes\nSetHandler server-status\n',
				);
				writeFileSync(join(media, 'image', '.htaccess'), 'RewriteEngine Off\n');
			});
		}, 30_000);
		test('(d) no generated rules yet (before the first boot): the same site includes the OFF copy, media open', async () => {
			await withApache('absent', openLegs);
		}, 30_000);
		test("(g) E4: the instance backend refuses every request without the host's secret; the engine sees the client's own address, never a forged one, never the secret", async () => {
			await withApache('private', backendLegs);
		}, 30_000);
		test("(h) one-machine publication host, shared media: the backend's publication vhost serves Rule B from the pushed include, no secret, nothing else", async () => {
			await withApache('private', publicationLegs, undefined, publicationMedia(true));
			await withApache('private', publicationUnpushedLegs, undefined, publicationMedia(false));
		}, 60_000);
		test('(k) RCZ-155: a slow request line on the backend port is cut by its read bound, never held for `Timeout`', async () => {
			await withApache('private', slowReadLegs);
		}, 300_000);
		test('(o) RDA-273: the first request after a restart of the engine, or of the backend, is served', async () => {
			await withApache('private', restartLegs);
		}, 30_000);
		test("(p) RDA-297: the plain-HTTP redirect drops the request's own port", async () => {
			await withApache('private', redirectLegs);
		}, 30_000);
		// RCZ-037: the premise of the installer's command order, on the real httpd — the backend's
		// configuration names the unit's RuntimeDirectory as DefaultRuntimeDir, which httpd judges
		// at PARSE time: `-t -f` fails on the absent dir (before the unit's first start), passes
		// once systemd made it. So the test runs in the unit (ExecStartPre), never as root before.
		test('(j) RCZ-037: `httpd -t -f backend.conf` fails while the runtime dir is absent, passes once it exists', () => {
			const root = mkdtempSync(join(DIR, 'runtime_'));
			const input = siteInput(root, freePort(), join(root, 'engine.sock'), true, 'private');
			const backend = localBackend(join(root, 'backend', 'zzrtdir'), 'zzrtdir', freePort());
			mkdirSync(backend.dir, { recursive: true });
			const conf = runnableBackendConf(renderApacheBackend(input, backend), backend);
			const run = join(backend.dir, 'run');
			assertDrillScratch('RCZ-037 leg', backend.files.conf, run);
			writeFileSync(backend.files.conf, conf);
			writeFileSync(backend.files.frontendSecret, renderFrontendSecret(DRILL_BACKEND_SECRET));
			writeFileSync(backend.files.backendSecret, renderBackendSecret(DRILL_BACKEND_SECRET));
			rmSync(run, { recursive: true, force: true });
			const test = () =>
				Bun.spawnSync([apacheBinary(), '-t', '-f', backend.files.conf], {
					stdout: 'pipe',
					stderr: 'pipe',
				});
			const absent = test();
			expect(absent.exitCode).not.toBe(0);
			expect(absent.stderr.toString()).toContain('DefaultRuntimeDir must be a valid directory');
			mkdirSync(run);
			const present = test();
			expect(present.exitCode, present.stderr.toString()).toBe(0);
		});
		test("(i) the whole one-machine topology: the publication site, from the agent's own web include, serves Rule B through the backend", async () => {
			let media = '';
			let config = '';
			await withApache(
				'private',
				(_port, backendPort) =>
					withPublicationSite(backendPort, media, config, publicationSiteLegs),
				undefined,
				(backend, at) => {
					media = at;
					config = backend.files.conf;
					publicationMedia(true)(backend, at);
				},
			);
		}, 60_000);
	},
);

describe('the backend drill writes only under the OS temp dir (test_db_marker_tripwire exemption)', () => {
	/** A backend whose files sit in `dir` (no apxs needed: no writer reaches the module dir). */
	const backendIn = (dir: string): ApacheBackend => ({
		instance: 'zzgate',
		port: 1,
		files: backendFiles(dir),
		dir,
		moduleDir: '/nonexistent',
	});
	// outside every temp root: a path under / and a symlink out of DIR to / — both unwritable to
	// this uid, so a broken guard fails on the write instead of planting files anywhere real
	const outside = '/zz_backend_drill_never_written';
	const plant = mkdtempSync(join(DIR, 'scratch_law_'));
	symlinkSync('/', join(plant, 'out'));
	const escapes = {
		'a path under /': outside,
		'a symlink out of the scratch': join(plant, 'out', 'zz_x'),
	};
	for (const [label, dir] of Object.entries(escapes)) {
		test(`${label}: every writer refuses, nothing written`, () => {
			const input = siteInput(
				mkdtempSync(join(DIR, 'law_')),
				1,
				'/nonexistent.sock',
				true,
				'absent',
			);
			const backend = backendIn(dir);
			expect(() => runnableBackendConf('', backend)).toThrow('runnableBackendConf: REFUSED');
			expect(() => spawnApacheBackend('', backend)).toThrow('spawnApacheBackend: REFUSED');
			expect(() => startLocalApacheBackend(input, backend)).toThrow('runnableBackendConf: REFUSED');
			expect(() => containerBackendFiles(dir, input, backendIn(plant))).toThrow(
				'containerBackendFiles: REFUSED',
			);
			expect(existsSync(dir)).toBe(false);
		});
	}
	test('inside the scratch: the container files are written; the temp root itself is refused', () => {
		const dir = mkdtempSync(join(DIR, 'law_ok_'));
		const input = siteInput(mkdtempSync(join(DIR, 'law_')), 1, '/nonexistent.sock', true, 'absent');
		containerBackendFiles(dir, input, backendIn(dir));
		expect(existsSync(join(dir, 'backend_secret.conf'))).toBe(true);
		// the temp roots the machine shares (this run's own directory is a folder inside one)
		for (const root of [osTmpDir(), '/tmp']) {
			expect(() => assertDrillScratch('probe', root), root).toThrow('probe: REFUSED');
		}
	});
});

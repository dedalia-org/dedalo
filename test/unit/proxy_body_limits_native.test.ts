/**
 * THE WEB SERVER'S BODY LIMITS FOLLOW THE ENGINE'S CAPS (src/core/install/host/web/body_limits.ts).
 *
 * The engine caps an API JSON body by caller class before it reads it (RCX-001/D2:
 * anonymous 64 KiB, authenticated 8 MiB); every shipped proxy config still admitted
 * 300 MB on every path. Now: the authenticated JSON cap + headroom everywhere, and an
 * API multipart upload — the only other body the engine takes — SERVER_MAX_BODY_BYTES
 * + headroom. Both computed from the CATALOG defaults, never hand-written.
 *
 * The legs:
 *  (a) the two limits ARE the catalog's caps + headroom (and the headroom is real:
 *      the engine, not the proxy, refuses a body just past its cap);
 *  (b) every SHIPPED config (deploy/*.conf, deploy/*.conf.tpl — the corpus helper,
 *      so a new file is covered) states exactly those values, the split block
 *      verbatim, and no other body limit;
 *  (c) a REAL nginx and a REAL Apache, serving the installer's own render and
 *      (nginx) each shipped nginx file made runnable, in front of a recording
 *      backend on a unix socket: a JSON body at the engine cap passes, one past
 *      the API limit is refused unread, a multipart upload past the API limit
 *      reaches the engine at its ORIGINAL path, one past the upload limit is
 *      refused, a multipart body to a non-API path gets no upload allowance, and
 *      the internal upload location is unreachable from outside.
 * nginx and Apache are REQUIRED on Linux (the CI image ships both): missing → RED.
 * Elsewhere a missing server is a skip with its reason.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import {
	apacheBinary,
	apacheMainConf,
	freePort,
	sh,
} from '../../scripts/lib/web_server_harness.ts';
import { SERVER_KEYS } from '../../src/config/catalog/server.ts';
import { projectRoot } from '../../src/config/env.ts';
import { instancePaths } from '../../src/core/install/host/layout.ts';
import { dropinStamp } from '../../src/core/install/host/systemd/render.ts';
import { renderApacheSite } from '../../src/core/install/host/web/apache.ts';
import {
	API_BODY_LIMIT_BYTES,
	apacheBodyLimitLines,
	MIB,
	NGINX_UPLOAD_LOCATION,
	nginxSize,
	nginxUploadSplitLines,
	proxyLimitBytes,
	UPLOAD_BODY_LIMIT_BYTES,
} from '../../src/core/install/host/web/body_limits.ts';
import { renderNginxSite } from '../../src/core/install/host/web/nginx.ts';
import type { SiteInput } from '../../src/core/install/host/web/site.ts';
import type { InstallAnswers } from '../../src/core/install/install_plan.ts';
import { deployProxyConfs } from '../helpers/deploy_stack_corpus.ts';

const AUTH_CAP = SERVER_KEYS.SERVER_MAX_JSON_BODY_AUTH_BYTES.default as number;
const UPLOAD_CAP = SERVER_KEYS.SERVER_MAX_BODY_BYTES.default as number;

describe('(a) the proxy limits are the catalog caps + headroom', () => {
	test('API = authenticated JSON cap + headroom; upload = SERVER_MAX_BODY_BYTES + headroom', () => {
		expect(API_BODY_LIMIT_BYTES).toBe(proxyLimitBytes(AUTH_CAP));
		expect(UPLOAD_BODY_LIMIT_BYTES).toBe(proxyLimitBytes(UPLOAD_CAP));
		// the headroom is real, bounded, and whole MiB (renders as nginx `<n>m`)
		for (const [limit, cap] of [
			[API_BODY_LIMIT_BYTES, AUTH_CAP],
			[UPLOAD_BODY_LIMIT_BYTES, UPLOAD_CAP],
		] as const) {
			expect(limit - cap).toBeGreaterThanOrEqual(MIB);
			expect(limit).toBeLessThanOrEqual(cap + Math.ceil(cap / 8) + MIB);
			expect(limit % MIB).toBe(0);
		}
		// the API limit is far below the 300 MB every path used to admit
		expect(API_BODY_LIMIT_BYTES).toBeLessThan(UPLOAD_BODY_LIMIT_BYTES);
		expect(API_BODY_LIMIT_BYTES).toBeLessThan(2 * AUTH_CAP);
	});
});

/** Every value a directive takes in `text` (`client_max_body_size 9m;`, `LimitRequestBody 123`). */
function directiveValues(text: string, directive: RegExp): string[] {
	return [...text.matchAll(directive)].map((match) => match[1] as string);
}

/** Occurrences of `needle` in `text`. */
function count(text: string, needle: string): number {
	return text.split(needle).length - 1;
}

/** The body of the `location ^~ /__dedalo_upload/` blocks in an nginx file. */
function uploadLocations(text: string): string[] {
	const out: string[] = [];
	const lines = text.split('\n');
	lines.forEach((line, index) => {
		if (line.trim() !== `location ^~ ${NGINX_UPLOAD_LOCATION} {`) return;
		const end = lines.findIndex((other, i) => i > index && other === '\t}');
		out.push(lines.slice(index + 1, end).join('\n'));
	});
	return out;
}

const API_LOCATION = 'location ~ ^/(api/v1/|dedalo/core/api/) {';

/** The (b) findings for one nginx text (shipped or rendered). */
function nginxFindings(text: string): string[] {
	const findings: string[] = [];
	const apiServers = count(text, API_LOCATION);
	if (apiServers === 0) findings.push('no API location');
	if (count(text, nginxUploadSplitLines('\t').join('\n')) !== apiServers)
		findings.push(
			'the server-scope split block (nginxUploadSplitLines) is not verbatim in every API server',
		);
	const uploads = uploadLocations(text);
	if (uploads.length !== apiServers)
		findings.push(`${uploads.length} upload locations for ${apiServers} API servers`);
	for (const body of uploads) {
		for (const line of [
			'internal;',
			`client_max_body_size ${nginxSize(UPLOAD_BODY_LIMIT_BYTES)};`,
			`rewrite ^${NGINX_UPLOAD_LOCATION.slice(0, -1)}(/.*)$ $1 break;`,
		])
			if (!body.includes(line)) findings.push(`upload location lacks '${line}'`);
		if (!/proxy_pass http:\/\/\S+;/.test(body)) findings.push('upload location proxies nowhere');
	}
	const allowed = new Set([nginxSize(API_BODY_LIMIT_BYTES), nginxSize(UPLOAD_BODY_LIMIT_BYTES)]);
	for (const value of directiveValues(text, /^\s*client_max_body_size\s+(\S+);/gm))
		if (!allowed.has(value)) findings.push(`client_max_body_size ${value} is not derived`);
	return findings;
}

/** The (b) findings for one Apache text (shipped or rendered). */
function apacheFindings(text: string): string[] {
	const findings: string[] = [];
	const vhosts = count(text, 'ProxyPass /api/v1/');
	if (vhosts === 0) findings.push('no API ProxyPass');
	const block = apacheBodyLimitLines('\t').join('\n');
	if (count(text, block) !== vhosts)
		findings.push('the body-limit block (apacheBodyLimitLines) is not verbatim in every API vhost');
	// the block's RewriteRules act only after RewriteEngine On, in the same vhost
	for (const vhost of text.split('<VirtualHost').slice(1))
		if (vhost.includes(block) && vhost.indexOf('RewriteEngine On') > vhost.indexOf(block))
			findings.push('the body-limit block precedes RewriteEngine On');
	// httpd does not apply LimitRequestBody to a proxied request: a line of it here only misleads
	for (const value of directiveValues(text, /^\s*LimitRequestBody\s+(\S+)/gm))
		findings.push(`LimitRequestBody ${value} bounds no proxied request`);
	return findings;
}

describe('(b) every shipped proxy config states the derived limits, and only those', () => {
	const confs = deployProxyConfs();

	test('the corpus holds the nginx and Apache files', () => {
		expect(confs.filter((file) => file.includes('nginx')).length).toBeGreaterThanOrEqual(3);
		expect(confs.filter((file) => file.includes('apache')).length).toBeGreaterThanOrEqual(1);
	});

	for (const file of confs) {
		test(file, () => {
			const text = readFileSync(join(projectRoot, file), 'utf8');
			const findings = file.includes('apache') ? apacheFindings(text) : nginxFindings(text);
			expect(findings, file).toHaveLength(0);
		});
	}

	test('control: a hand-written limit and a missing split are reported', () => {
		const shipped = readFileSync(join(projectRoot, 'deploy/nginx.simple.conf'), 'utf8');
		expect(
			nginxFindings(
				shipped.replace(
					`client_max_body_size ${nginxSize(API_BODY_LIMIT_BYTES)};`,
					'client_max_body_size 300m;',
				),
			).length,
		).toBeGreaterThan(0);
		expect(nginxFindings(shipped.replace('internal;', '')).length).toBeGreaterThan(0);
		const apache = readFileSync(join(projectRoot, 'deploy/apache.conf'), 'utf8');
		expect(
			apacheFindings(apache.replace('\tRewriteEngine On\n', '\tLimitRequestBody 314572800\n'))
				.length,
		).toBeGreaterThan(0);
	});
});

// ── (c) real servers ─────────────────────────────────────────────────────────

const LINUX = process.platform === 'linux';
const NGINX =
	Bun.which('nginx') ?? Bun.which('nginx', { PATH: '/usr/sbin:/usr/local/sbin:/opt/homebrew/bin' });
const APXS =
	Bun.which('apxs') ?? Bun.which('apxs', { PATH: '/usr/bin:/usr/sbin:/opt/homebrew/bin' });
const OPENSSL = Bun.which('openssl');
const HOST = 'localhost';

const DIR = mkdtempSync(join(tmpdir(), 'zz-body-limits-'));
// Short: a unix socket path is capped at 104 bytes on macOS (Apache's proxy too).
const SOCKET_DIR = mkdtempSync('/tmp/zzbl-');
afterAll(() => {
	rmSync(DIR, { recursive: true, force: true });
	rmSync(SOCKET_DIR, { recursive: true, force: true });
});

/** What the backend (the engine's place) received. */
interface Seen {
	path: string;
	type: string;
	length: number;
}

/** A recording backend on a unix socket: answers 200 with what it received. */
function startBackend(socket: string): { seen: Seen[]; stop: () => void } {
	const seen: Seen[] = [];
	const server = Bun.serve({
		unix: socket,
		maxRequestBodySize: 2 * UPLOAD_BODY_LIMIT_BYTES,
		async fetch(request) {
			const body = await request.arrayBuffer();
			seen.push({
				path: new URL(request.url).pathname,
				type: request.headers.get('content-type') ?? '',
				length: body.byteLength,
			});
			return new Response('ENGINE');
		},
	});
	return { seen, stop: () => server.stop(true) };
}

/** One raw HTTP/1.1 request: a body, or only a declared Content-Length (no body sent). */
function send(
	port: number,
	tls: boolean,
	method: string,
	path: string,
	type: string,
	body: Uint8Array | { declared: number } | null,
): Promise<number> {
	const length = body === null ? 0 : body instanceof Uint8Array ? body.byteLength : body.declared;
	const head = [
		`${method} ${path} HTTP/1.1`,
		`Host: ${HOST}`,
		...(type ? [`Content-Type: ${type}`] : []),
		...(method === 'GET' ? [] : [`Content-Length: ${length}`]),
		'Connection: close',
		'',
		'',
	].join('\r\n');
	return new Promise((resolve, reject) => {
		const socket = tls
			? tlsConnect({ host: '127.0.0.1', port, servername: HOST, rejectUnauthorized: false })
			: netConnect({ host: '127.0.0.1', port });
		let answer = '';
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error(`no answer for ${method} ${path} on :${port}`));
		}, 20_000);
		const settle = () => {
			const status = /^HTTP\/1\.[01] (\d{3})/.exec(answer);
			if (!status) return false;
			clearTimeout(timer);
			socket.destroy();
			resolve(Number(status[1]));
			return true;
		};
		socket.on(tls ? 'secureConnect' : 'connect', () => {
			socket.write(head);
			if (body instanceof Uint8Array) socket.write(body);
		});
		socket.on('data', (chunk) => {
			answer += chunk.toString('latin1');
			settle();
		});
		socket.on('error', (error) => {
			if (!settle()) {
				clearTimeout(timer);
				reject(error);
			}
		});
		socket.on('close', () => {
			if (!settle()) {
				clearTimeout(timer);
				reject(new Error(`closed without a status: ${method} ${path}`));
			}
		});
	});
}

const MULTIPART = 'multipart/form-data; boundary=zz';

/** The (c) legs against a proxy on `port` in front of `backend`. */
async function legs(
	port: number,
	tls: boolean,
	backend: { seen: Seen[] },
	internalProbe: boolean,
): Promise<void> {
	const before = () => backend.seen.length;
	// a JSON body at the engine's authenticated cap passes to the engine
	let n = before();
	expect(
		await send(port, tls, 'POST', '/api/v1/json', 'application/json', new Uint8Array(AUTH_CAP)),
	).toBe(200);
	expect(backend.seen.slice(n)).toEqual([
		{ path: '/api/v1/json', type: 'application/json', length: AUTH_CAP },
	]);
	// one past the API limit is refused by the proxy, unread by the engine
	n = before();
	expect(
		await send(
			port,
			tls,
			'POST',
			'/api/v1/json',
			'application/json',
			new Uint8Array(API_BODY_LIMIT_BYTES + 1),
		),
	).toBe(413);
	expect(backend.seen.length).toBe(n);
	// a multipart upload past the API limit reaches the engine at its ORIGINAL path, whole
	n = before();
	const chunk = API_BODY_LIMIT_BYTES + MIB;
	expect(
		await send(port, tls, 'POST', '/dedalo/core/api/v1/json', MULTIPART, new Uint8Array(chunk)),
	).toBe(200);
	expect(backend.seen.slice(n)).toEqual([
		{ path: '/dedalo/core/api/v1/json', type: MULTIPART, length: chunk },
	]);
	// one declared past the upload limit is refused
	n = before();
	expect(
		await send(port, tls, 'POST', '/api/v1/json', MULTIPART, {
			declared: UPLOAD_BODY_LIMIT_BYTES + 1,
		}),
	).toBe(413);
	expect(backend.seen.length).toBe(n);
	// a multipart body to a NON-API path gets no upload allowance
	expect(await send(port, tls, 'POST', '/dedalo/lib/zz', MULTIPART, new Uint8Array(chunk))).toBe(
		413,
	);
	expect(backend.seen.length).toBe(n);
	if (internalProbe) {
		// the internal upload location is not reachable from outside
		expect(await send(port, tls, 'GET', `${NGINX_UPLOAD_LOCATION}api/v1/json`, '', null)).toBe(404);
		expect(backend.seen.length).toBe(n);
	}
}

/** A self-signed certificate for `HOST`. */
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

/** The installer's input for a scratch instance proxying to `socket`. */
function siteInput(root: string, httpsPort: number, socket: string): SiteInput {
	mkdirSync(join(root, 'log'), { recursive: true });
	mkdirSync(join(root, 'www', 'dedalo', 'media'), { recursive: true });
	const answers = {
		instance: 'zzbl',
		install_dir: join(root, 'home'),
		service_user: 'ded_zzbl',
		service_group: 'ded_zzbl',
		media_path: join(root, 'www', 'dedalo', 'media'),
		unix_socket: socket,
		backup_dir: join(root, 'backups'),
		backup_site_builder: false,
		server_name: HOST,
		http_port: String(freePort()),
		https_port: String(httpsPort),
		media_access_mode: 'false',
		tls_mode: 'files',
		tls_extra_names: '',
	} as unknown as InstallAnswers;
	return {
		paths: { ...instancePaths(answers, '1.4.5', 'ded_zzbl'), clientPublish: join(root, 'client') },
		answers,
		stamp: dropinStamp('zzbl', `sha256:${'ab'.repeat(32)}`),
		cert: certificate(root),
		acme: false,
		logDir: join(root, 'log'),
		mediaRules: { server: join(root, 'none.conf'), map: join(root, 'none_map.conf'), note: [] },
	};
}

/** Wait until something answers on `port` (or the server died). */
async function waitUp(
	port: number,
	tls: boolean,
	server: Bun.Subprocess,
	log: string,
): Promise<void> {
	for (let attempt = 0; attempt < 80; attempt++) {
		if (server.exitCode !== null) break;
		try {
			await send(port, tls, 'GET', '/zz-up', '', null);
			return;
		} catch {
			await Bun.sleep(100);
		}
	}
	server.kill('SIGKILL');
	const said = await Bun.file(log)
		.text()
		.catch(() => '');
	throw new Error(`nothing answered on 127.0.0.1:${port}: ${said.slice(-2000)}`);
}

/** Run nginx over `site` (an http-scope include) and the legs on `port`. */
async function nginxDrill(
	root: string,
	site: string,
	port: number,
	tls: boolean,
	backend: { seen: Seen[] },
) {
	writeFileSync(join(root, 'site.conf'), site);
	const tmp = join(root, 'nginx_tmp');
	mkdirSync(tmp, { recursive: true });
	writeFileSync(
		join(root, 'nginx.conf'),
		[
			'daemon off;',
			`pid ${root}/nginx.pid;`,
			`error_log ${root}/nginx_error.log warn;`,
			'events { worker_connections 64; }',
			'http {',
			'\taccess_log off;',
			...['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'].map(
				(t) => `\t${t}_temp_path ${tmp}/${t};`,
			),
			`\tinclude ${root}/site.conf;`,
			'}',
			'',
		].join('\n'),
	);
	const server = Bun.spawn([NGINX as string, '-p', root, '-c', join(root, 'nginx.conf')], {
		stdin: 'ignore',
		stdout: 'ignore',
		stderr: 'pipe',
	});
	try {
		await waitUp(port, tls, server, join(root, 'nginx_error.log'));
		await legs(port, tls, backend, true);
	} finally {
		server.kill('SIGQUIT');
		await server.exited;
	}
}

/** A shipped nginx file made runnable: our socket, our ports, our certificate, no IPv6. */
function runnableShipped(
	file: string,
	socket: string,
	ports: { http: number; https: number },
	root: string,
): string {
	const cert = certificate(root);
	return readFileSync(join(projectRoot, file), 'utf8')
		.split('\n')
		.filter((line) => !/^\s*listen \[::\]/.test(line))
		.join('\n')
		.replace(/server unix:\/run\/dedalo\/dedalo_ts\.sock;/g, `server unix:${socket};`)
		.replace(/^(\s*)listen 80;/gm, `$1listen 127.0.0.1:${ports.http};`)
		.replace(/^(\s*)listen 443 ssl;/gm, `$1listen 127.0.0.1:${ports.https} ssl;`)
		.replace(/^(\s*)ssl_certificate\s+\S+;/gm, `$1ssl_certificate ${cert.fullchain};`)
		.replace(/^(\s*)ssl_certificate_key\s+\S+;/gm, `$1ssl_certificate_key ${cert.key};`)
		.replace(/@@SERVER_NAME@@/g, HOST)
		.replace(/^(\s*)root \/srv;/gm, `$1root ${root};`);
}

const nginxMissing = NGINX === null || OPENSSL === null;
describe.skipIf(nginxMissing && !LINUX)('(c) a real nginx enforces the derived limits', () => {
	test('nginx + openssl are present (required on Linux)', () => {
		expect(nginxMissing ? 'nginx/openssl missing on PATH' : 'present').toBe('present');
	});

	test("the installer's render", async () => {
		const root = join(DIR, 'nginx_render');
		mkdirSync(root);
		const socket = join(SOCKET_DIR, 'r.sock');
		const backend = startBackend(socket);
		try {
			const port = freePort();
			const site = renderNginxSite(siteInput(root, port, socket))
				.split('\n')
				.filter((line) => !/^\s*listen \[::\]/.test(line))
				.join('\n');
			await nginxDrill(root, site, port, true, backend);
		} finally {
			backend.stop();
		}
	}, 60_000);

	for (const file of deployProxyConfs().filter((name) => name.includes('nginx'))) {
		test(`the shipped ${file}`, async () => {
			const root = join(DIR, file.replace(/\W/g, '_'));
			mkdirSync(root);
			const socket = join(SOCKET_DIR, `${count(file, '.')}${file.length}.sock`);
			const backend = startBackend(socket);
			try {
				const ports = { http: freePort(), https: freePort() };
				const site = runnableShipped(file, socket, ports, root);
				// the API server is the TLS one where the file has one, else the plain one
				const tls = /listen 127\.0\.0\.1:\d+ ssl;/.test(site);
				await nginxDrill(root, site, tls ? ports.https : ports.http, tls, backend);
			} finally {
				backend.stop();
			}
		}, 60_000);
	}
});

const apacheMissing = APXS === null || OPENSSL === null;
describe.skipIf(apacheMissing && !LINUX)('(c) a real Apache enforces the derived limits', () => {
	test('apxs (Apache) + openssl are present (required on Linux)', () => {
		expect(apacheMissing ? 'apxs/openssl missing on PATH' : 'present').toBe('present');
	});

	test("the installer's render", async () => {
		const root = join(DIR, 'apache_render');
		mkdirSync(join(root, 'www'), { recursive: true });
		const socket = join(SOCKET_DIR, 'a.sock');
		const backend = startBackend(socket);
		try {
			const port = freePort();
			writeFileSync(join(root, 'site.conf'), renderApacheSite(siteInput(root, port, socket)));
			const main = apacheMainConf(root, port, join(root, 'site.conf'), true, {
				modules: ['ssl', 'proxy', 'proxy_http', 'log_config'],
			});
			writeFileSync(join(root, 'httpd.conf'), main);
			const server = Bun.spawn(
				[apacheBinary(), '-d', root, '-f', join(root, 'httpd.conf'), '-DFOREGROUND'],
				{
					stdin: 'ignore',
					stdout: 'ignore',
					stderr: 'pipe',
				},
			);
			try {
				await waitUp(port, true, server, join(root, 'httpd_error.log'));
				await legs(port, true, backend, false);
			} finally {
				server.kill('SIGTERM');
				await server.exited;
			}
		} finally {
			backend.stop();
		}
	}, 60_000);
});

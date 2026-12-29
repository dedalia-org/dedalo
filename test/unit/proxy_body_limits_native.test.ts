/**
 * THE WEB SERVER'S BODY LIMITS FOLLOW THE ENGINE'S CAPS (src/core/install/host/web/body_limits.ts).
 *
 * The engine caps an API JSON body by caller class before it reads it (RCX-001/D2:
 * anonymous 64 KiB, authenticated 8 MiB); every shipped proxy config still admitted
 * 300 MB on every path. Now: the authenticated JSON cap + headroom everywhere, and an
 * API multipart upload — the only other body the engine takes — SERVER_MAX_BODY_BYTES
 * + headroom. Both computed from the engine's EFFECTIVE caps, never hand-written.
 *
 * The legs:
 *  (a) the two limits ARE the caps + headroom (and the headroom is real: the engine,
 *      not the proxy, refuses a body just past its cap); an instance's private/.env
 *      is read the way the engine reads it (clamp, garbage → default, none → default);
 *  (b) every SHIPPED config (deploy/*.conf, deploy/*.conf.tpl — the corpus helper,
 *      so a new file is covered) states exactly the DEFAULT values, the split block
 *      verbatim, and no other body limit; a production render FOLLOWS the instance's
 *      .env (the host fact, through siteText) — a raised key raises the site;
 *  (c) a REAL nginx and a REAL Apache, serving the installer's own render (at the
 *      defaults AND at a raised cap) and every shipped file made runnable, in front
 *      of a recording backend on a unix socket: a JSON body at the engine cap passes,
 *      one past the API limit is refused unread, a multipart upload past the API
 *      limit reaches the engine at its ORIGINAL path, one past the upload limit is
 *      refused (Apache: a 16-digit declared length too), a multipart body to a
 *      non-API path gets no upload allowance, and the internal upload location is
 *      unreachable from outside. A server is "up" only when a nonce probe reached
 *      THIS case's backend through it (never a foreign listener on a raced port); a
 *      lost port race (bind failure) retries on fresh ports.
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
import { catalogEntry } from '../../src/config/catalog/index.ts';
import { SERVER_KEYS } from '../../src/config/catalog/server.ts';
import { projectRoot } from '../../src/config/env.ts';
import { instanceBodyCaps } from '../../src/core/install/host/facts.ts';
import { hostFs } from '../../src/core/install/host/fs.ts';
import { instancePaths } from '../../src/core/install/host/layout.ts';
import { siteText } from '../../src/core/install/host/production/web.ts';
import { dropinStamp } from '../../src/core/install/host/systemd/render.ts';
import { renderApacheSite } from '../../src/core/install/host/web/apache.ts';
import {
	type ApacheBackend,
	renderApacheBackend,
} from '../../src/core/install/host/web/apache_backend.ts';
import {
	API_BODY_LIMIT_BYTES,
	apacheBodyLimitLines,
	bodyCapsFromEnvText,
	DEFAULT_BODY_CAPS,
	DEFAULT_PROXY_LIMITS,
	type EngineBodyCaps,
	MIB,
	NGINX_UPLOAD_LOCATION,
	nginxSize,
	nginxUploadLocationLines,
	nginxUploadSplitLines,
	type ProxyBodyLimits,
	proxyBodyLimits,
	proxyLimitBytes,
	UPLOAD_BODY_LIMIT_BYTES,
	UPLOAD_CONTENT_TYPE_PATTERN,
} from '../../src/core/install/host/web/body_limits.ts';
import { renderNginxSite } from '../../src/core/install/host/web/nginx.ts';
import type { SiteInput } from '../../src/core/install/host/web/site.ts';
import type { InstallAnswers } from '../../src/core/install/install_plan.ts';
import {
	localBackend,
	runnableBackendConf,
	spawnApacheBackend,
	waitBackend,
} from '../helpers/apache_backend_drill.ts';
import { deployProxyConfs } from '../helpers/deploy_stack_corpus.ts';
import { HOST_VARIANTS, productionPlanCtx } from '../helpers/install_host_scratch.ts';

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

	test("an instance's private/.env is read as the engine reads it", () => {
		expect(bodyCapsFromEnvText(null)).toEqual(DEFAULT_BODY_CAPS);
		expect(bodyCapsFromEnvText('# nothing set\nDB_NAME=x\n')).toEqual(DEFAULT_BODY_CAPS);
		expect(
			bodyCapsFromEnvText(
				'SERVER_MAX_JSON_BODY_AUTH_BYTES=16777216\nSERVER_MAX_BODY_BYTES="536870912"\n',
			),
		).toEqual({ jsonAuthBytes: 16 * MIB, uploadBytes: 512 * MIB });
		// garbage → the default; below the catalog clamp → the clamp (config/readers.ts readNumber)
		const clampMin = SERVER_KEYS.SERVER_MAX_JSON_BODY_AUTH_BYTES.clamp.min;
		expect(
			bodyCapsFromEnvText('SERVER_MAX_JSON_BODY_AUTH_BYTES=12m\nSERVER_MAX_BODY_BYTES=0\n'),
		).toEqual({
			jsonAuthBytes: AUTH_CAP,
			uploadBytes: SERVER_KEYS.SERVER_MAX_BODY_BYTES.clamp.min,
		});
		expect(bodyCapsFromEnvText('SERVER_MAX_JSON_BODY_AUTH_BYTES=1\n').jsonAuthBytes).toBe(clampMin);
	});

	// RCY-356: server.ts read the key as `Number(readString(k)) || 256 MiB` — a reading of
	// its own that kept 256 MiB for a 0 the installer and the check clamp to 1. ONE reading now.
	test('ONE reading: the cap server.ts hands Bun is the catalog reader’s, and the installer reads every awkward value alike', async () => {
		const { MAX_REQUEST_BODY_BYTES } = await import('../../src/server.ts');
		const { config } = await import('../../src/config/config.ts');
		const { readNumber } = await import('../../src/config/readers.ts');
		expect(MAX_REQUEST_BODY_BYTES).toBe(config.ops.requestBodyBytes);
		expect(MAX_REQUEST_BODY_BYTES).toBe(readNumber('SERVER_MAX_BODY_BYTES'));
		// the server's OWN module, loaded in a fresh process under awkward values: what it
		// hands Bun equals the installer's reading of the same .env line
		for (const value of ['0', 'abc', '-5', '1e3']) {
			const probe = Bun.spawnSync(
				[
					process.execPath,
					'-e',
					"const s = await import('./src/server.ts'); console.log('CAP=' + s.MAX_REQUEST_BODY_BYTES); process.exit(0)",
				],
				{
					cwd: join(import.meta.dir, '../..'),
					env: { ...process.env, SERVER_MAX_BODY_BYTES: value },
					stdout: 'pipe',
					stderr: 'pipe',
					timeout: 60_000,
				},
			);
			const cap = /CAP=(\d+)/.exec(probe.stdout.toString())?.[1];
			expect({ value, server: Number(cap) }).toEqual({
				value,
				server: bodyCapsFromEnvText(`SERVER_MAX_BODY_BYTES=${value}\n`).uploadBytes,
			});
		}
		const kept = process.env.SERVER_MAX_BODY_BYTES;
		try {
			for (const value of ['0', '', 'abc', '-5', '1e3', '536870912', ' 7 ']) {
				process.env.SERVER_MAX_BODY_BYTES = value;
				expect({ value, engine: readNumber('SERVER_MAX_BODY_BYTES') }).toEqual({
					value,
					engine: bodyCapsFromEnvText(`SERVER_MAX_BODY_BYTES=${value}\n`).uploadBytes,
				});
			}
		} finally {
			if (kept === undefined) delete process.env.SERVER_MAX_BODY_BYTES;
			else process.env.SERVER_MAX_BODY_BYTES = kept;
		}
	});

	test("the host fact reads the instance's own private/.env (none yet: the defaults)", () => {
		const root = mkdtempSync(join(tmpdir(), 'zz-body-caps-fact-'));
		try {
			const fs = hostFs(root);
			const paths = { privateDir: '/home/zz/private' };
			expect(instanceBodyCaps(fs, paths)).toEqual(DEFAULT_BODY_CAPS);
			mkdirSync(join(root, 'home/zz/private'), { recursive: true });
			writeFileSync(
				join(root, 'home/zz/private/.env'),
				'SERVER_MAX_JSON_BODY_AUTH_BYTES=16777216\n',
			);
			expect(instanceBodyCaps(fs, paths)).toEqual({
				...DEFAULT_BODY_CAPS,
				jsonAuthBytes: 16 * MIB,
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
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

/** The (b) findings for one nginx text (shipped or rendered) against `limits`. */
function nginxFindings(text: string, limits: ProxyBodyLimits): string[] {
	const findings: string[] = [];
	const apiServers = count(text, API_LOCATION);
	if (apiServers === 0) findings.push('no API location');
	if (count(text, nginxUploadSplitLines('\t', limits).join('\n')) !== apiServers)
		findings.push(
			'the server-scope split block (nginxUploadSplitLines) is not verbatim in every API server',
		);
	const uploads = uploadLocations(text);
	if (uploads.length !== apiServers)
		findings.push(`${uploads.length} upload locations for ${apiServers} API servers`);
	for (const body of uploads) {
		for (const line of nginxUploadLocationLines(limits))
			if (!body.includes(line)) findings.push(`upload location lacks '${line}'`);
		if (!/proxy_pass http:\/\/\S+;/.test(body)) findings.push('upload location proxies nowhere');
	}
	const allowed = new Set([nginxSize(limits.apiBytes), nginxSize(limits.uploadBytes)]);
	for (const value of directiveValues(text, /^\s*client_max_body_size\s+(\S+);/gm))
		if (!allowed.has(value)) findings.push(`client_max_body_size ${value} is not derived`);
	return findings;
}

/** The (b) findings for one Apache text (shipped or rendered) against `limits`. */
function apacheFindings(text: string, limits: ProxyBodyLimits): string[] {
	const findings: string[] = [];
	// Owner ruling E4: an instance's own backend (it listens on the loopback only) is reached
	// only through the host vhost, which bounds the body — it states no limit itself.
	const backend =
		/^Listen 127\.0\.0\.1:\d+$/m.test(text) && !/^Listen (?!127\.0\.0\.1:)/m.test(text);
	const block = apacheBodyLimitLines('\t', limits).join('\n');
	// every vhost that proxies (the host's: `ProxyPass /` to the instance backend)
	const vhosts = text
		.split('<VirtualHost')
		.slice(1)
		.filter((vhost) => /^\s*ProxyPass\s/m.test(vhost)).length;
	if (backend) {
		if (count(text, block.replaceAll('\n\t', '\n').replace(/^\t/, '')) > 0)
			findings.push('the instance backend repeats the host body limits');
	} else {
		if (vhosts === 0) findings.push('no proxying vhost');
		if (count(text, block) !== vhosts)
			findings.push(
				'the body-limit block (apacheBodyLimitLines) is not verbatim in every proxying vhost',
			);
	}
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
			const findings = file.includes('apache')
				? apacheFindings(text, DEFAULT_PROXY_LIMITS)
				: nginxFindings(text, DEFAULT_PROXY_LIMITS);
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
				DEFAULT_PROXY_LIMITS,
			).length,
		).toBeGreaterThan(0);
		expect(
			nginxFindings(shipped.replace('internal;', ''), DEFAULT_PROXY_LIMITS).length,
		).toBeGreaterThan(0);
		const apache = readFileSync(join(projectRoot, 'deploy/apache.conf'), 'utf8');
		expect(
			apacheFindings(
				apache.replace('\tRewriteEngine On\n', '\tLimitRequestBody 314572800\n'),
				DEFAULT_PROXY_LIMITS,
			).length,
		).toBeGreaterThan(0);
	});

	test('a production render FOLLOWS the instance .env (siteText over the host fact)', () => {
		const raised: EngineBodyCaps = { jsonAuthBytes: 16 * MIB, uploadBytes: 512 * MIB };
		const nginx = HOST_VARIANTS.find((variant) => variant.web === 'nginx');
		const apache = HOST_VARIANTS.find((variant) => variant.web === 'apache');
		expect(nginx && apache).toBeTruthy();
		for (const variant of [nginx, apache]) {
			const base = productionPlanCtx(variant as (typeof HOST_VARIANTS)[number]);
			const findings = variant?.web === 'apache' ? apacheFindings : nginxFindings;
			const cert = { fullchain: '/zz/fullchain.pem', key: '/zz/privkey.pem' };
			// the fact present: the site is derived from it, and not from the defaults
			const followed = siteText({ ...base, facts: { ...base.facts, bodyCaps: raised } }, cert);
			expect(findings(followed, proxyBodyLimits(raised)), variant?.web).toHaveLength(0);
			expect(findings(followed, DEFAULT_PROXY_LIMITS).length, variant?.web).toBeGreaterThan(0);
			// a state frozen before the fact: the defaults
			const { bodyCaps: _absent, ...frozen } = { ...base.facts, bodyCaps: undefined };
			expect(
				findings(siteText({ ...base, facts: frozen }, cert), DEFAULT_PROXY_LIMITS),
			).toHaveLength(0);
		}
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
/** A raised configuration: 16 MiB JSON (past the DEFAULT API limit), 512 MiB uploads. */
const RAISED: EngineBodyCaps = { jsonAuthBytes: 16 * MIB, uploadBytes: 512 * MIB };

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

interface Backend {
	seen: Seen[];
	/** The liveness nonces that reached THIS backend (`?probe=<nonce>`), apart from `seen`. */
	probes: Set<string>;
	stop: () => void;
}

/** A recording backend on a unix socket: answers 200 with what it received. */
function startBackend(socket: string): Backend {
	const seen: Seen[] = [];
	const probes = new Set<string>();
	const server = Bun.serve({
		unix: socket,
		maxRequestBodySize: 1024 * MIB,
		async fetch(request) {
			const url = new URL(request.url);
			const body = await request.arrayBuffer();
			const nonce = url.searchParams.get('probe');
			if (nonce !== null) probes.add(nonce);
			else
				seen.push({
					path: url.pathname,
					type: request.headers.get('content-type') ?? '',
					length: body.byteLength,
				});
			return new Response('ENGINE');
		},
	});
	return { seen, probes, stop: () => server.stop(true) };
}

/** One raw HTTP/1.1 request: a body, or only a declared Content-Length (no body sent). */
function send(
	port: number,
	tls: boolean,
	method: string,
	path: string,
	type: string,
	body: Uint8Array | { declared: string } | null,
): Promise<number> {
	const length =
		body === null ? '0' : body instanceof Uint8Array ? String(body.byteLength) : body.declared;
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

/** Where a drill's proxy listens, and what it must enforce. */
interface Target {
	port: number;
	tls: boolean;
	backend: Backend;
	caps: EngineBodyCaps;
	/** nginx only: the internal upload location exists to be probed. */
	internalProbe: boolean;
}

/** The chunks the shipped client sends at once. */
const CHUNKS_AT_ONCE = Number(catalogEntry('DEDALO_UPLOAD_SERVICE_MAX_CONCURRENT').default);

/** The (c) legs against a proxy enforcing proxyBodyLimits(target.caps). */
async function legs({ port, tls, backend, caps, internalProbe }: Target): Promise<void> {
	const limits = proxyBodyLimits(caps);
	const before = () => backend.seen.length;
	// a JSON body at the engine's authenticated cap passes to the engine
	let n = before();
	expect(
		await send(
			port,
			tls,
			'POST',
			'/api/v1/json',
			'application/json',
			new Uint8Array(caps.jsonAuthBytes),
		),
	).toBe(200);
	expect(backend.seen.slice(n)).toEqual([
		{ path: '/api/v1/json', type: 'application/json', length: caps.jsonAuthBytes },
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
			new Uint8Array(limits.apiBytes + 1),
		),
	).toBe(413);
	expect(backend.seen.length).toBe(n);
	// a multipart upload past the API limit reaches the engine at its ORIGINAL path, whole
	n = before();
	const chunk = limits.apiBytes + MIB;
	expect(
		await send(port, tls, 'POST', '/dedalo/core/api/v1/json', MULTIPART, new Uint8Array(chunk)),
	).toBe(200);
	expect(backend.seen.slice(n)).toEqual([
		{ path: '/dedalo/core/api/v1/json', type: MULTIPART, length: chunk },
	]);
	// one declared past the upload limit is refused; so is a length too long to compare
	n = before();
	for (const declared of [String(limits.uploadBytes + 1), '1000000000000000'])
		expect(await send(port, tls, 'POST', '/api/v1/json', MULTIPART, { declared }), declared).toBe(
			413,
		);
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
		// the client's own burst of chunks passes whole; the same burst of JSON does not (SEC-21)
		const burst = (type: string) =>
			Promise.all(
				Array.from({ length: CHUNKS_AT_ONCE }, () =>
					send(port, tls, 'POST', '/api/v1/json', type, new Uint8Array(16)),
				),
			);
		expect((await burst(MULTIPART)).filter((status) => status !== 200)).toEqual([]);
		expect(await burst('application/json')).toContain(503);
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
function siteInput(
	root: string,
	ports: Ports,
	socket: string,
	bodyCaps: EngineBodyCaps,
): SiteInput {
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
		http_port: String(ports.http),
		https_port: String(ports.https),
		media_access_mode: 'false',
		tls_mode: 'files',
		tls_extra_names: '',
	} as unknown as InstallAnswers;
	return {
		paths: {
			...instancePaths(answers, '1.4.5', 'ded_zzbl'),
			clientRoot: join(root, 'client', 'dedalo'),
		},
		answers,
		stamp: dropinStamp('zzbl', `sha256:${'ab'.repeat(32)}`),
		cert: certificate(root),
		acme: false,
		logDir: join(root, 'log'),
		// No media gate at all (the docker shape): this drill is not about the rules
		// (their own gates: media_rules_copy_native, web_site_gate_drill).
		mediaRules: null,
		bodyCaps,
	};
}

interface Ports {
	http: number;
	https: number;
}

/** The server lost its port to another listener between freePort() and bind (#7). */
class PortRace extends Error {}

/** A server log line that says the bind failed. */
const BIND_FAILED = /Address already in use|could not bind|make_sock|bind\(\) to .* failed/i;

/**
 * Wait until the server answers on `port` WITH THIS CASE'S BACKEND behind it: a
 * nonce probe must reach `backend`. An answer that did not (a foreign listener
 * won the raced port) or a bind failure in the log is a PortRace; anything else
 * that never comes up is a plain failure.
 */
async function waitUp(target: Target, server: Bun.Subprocess, log: string): Promise<void> {
	const nonce = crypto.randomUUID();
	let answered = false;
	for (let attempt = 0; attempt < 80 && !answered && server.exitCode === null; attempt++) {
		answered = await send(
			target.port,
			target.tls,
			'GET',
			`/api/v1/json?probe=${nonce}`,
			'',
			null,
		).then(
			() => true,
			() => false,
		);
		if (!answered) await Bun.sleep(100);
	}
	if (answered && target.backend.probes.has(nonce)) return;
	server.kill('SIGKILL');
	await server.exited;
	const said = await Bun.file(log)
		.text()
		.catch(() => '');
	if (answered || BIND_FAILED.test(said))
		throw new PortRace(`127.0.0.1:${target.port} was taken: ${said.slice(-500)}`);
	throw new Error(`nothing answered on 127.0.0.1:${target.port}: ${said.slice(-2000)}`);
}

/** Run `drill` on fresh ports; a lost port race retries (at most 3 tries), anything else fails. */
async function onFreshPorts(drill: (ports: Ports) => Promise<void>): Promise<void> {
	let race: PortRace | null = null;
	for (let attempt = 0; attempt < 3; attempt++) {
		race = await drill({ http: freePort(), https: freePort() }).then(
			() => null,
			(error: unknown) => {
				if (error instanceof PortRace) return error;
				throw error;
			},
		);
		if (race === null) break;
	}
	if (race !== null) throw race;
}

/** Run `server` until up, then the legs; always stop it. */
async function drive(
	target: Target,
	spawn: () => Bun.Subprocess,
	log: string,
	signal: NodeJS.Signals,
): Promise<void> {
	const server = spawn();
	try {
		await waitUp(target, server, log);
		await legs(target);
	} finally {
		server.kill(signal);
		await server.exited;
	}
}

/** Run nginx over `site` (an http-scope include) and the legs on `target`. */
async function nginxDrill(root: string, site: string, target: Target) {
	writeFileSync(join(root, 'site.conf'), site);
	const tmp = join(root, 'nginx_tmp');
	mkdirSync(tmp, { recursive: true });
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
			`\tinclude ${root}/site.conf;`,
			'}',
			'',
		].join('\n'),
	);
	await drive(
		target,
		() =>
			Bun.spawn([NGINX as string, '-p', root, '-c', join(root, 'nginx.conf')], {
				stdin: 'ignore',
				stdout: 'ignore',
				stderr: 'ignore',
			}),
		join(root, 'nginx_error.log'),
		'SIGQUIT',
	);
}

/** The instance's own backend a drill serves (owner ruling E4): its runnable conf. */
interface InstanceBackend {
	conf: string;
	backend: ApacheBackend;
}

/** A fresh instance backend for the drill in `root` (its files in `root/instance_backend`). */
function instanceBackendOf(root: string, instance: string): ApacheBackend {
	const backend = localBackend(join(root, 'instance_backend'), instance, freePort());
	mkdirSync(backend.dir, { recursive: true });
	return backend;
}

/**
 * Run the instance's backend, then Apache over `site` (a server-scope include)
 * listening on `target.port`, and the legs — every request crosses BOTH (E4).
 */
async function apacheDrill(
	root: string,
	site: string,
	target: Target,
	modules: string[],
	instance: InstanceBackend,
) {
	const backendServer = spawnApacheBackend(instance.conf, instance.backend);
	try {
		await waitBackend(instance.backend, backendServer);
		await apacheHostDrill(root, site, target, modules);
	} finally {
		backendServer.kill('SIGTERM');
		await backendServer.exited;
	}
}

/** The host's Apache over `site`, and the legs. */
async function apacheHostDrill(root: string, site: string, target: Target, modules: string[]) {
	mkdirSync(join(root, 'www'), { recursive: true });
	writeFileSync(join(root, 'site.conf'), site);
	writeFileSync(
		join(root, 'httpd.conf'),
		apacheMainConf(root, target.port, join(root, 'site.conf'), true, {
			modules: ['ssl', 'proxy', 'proxy_http', 'log_config', ...modules],
		}),
	);
	await drive(
		target,
		() =>
			Bun.spawn([apacheBinary(), '-d', root, '-f', join(root, 'httpd.conf'), '-DFOREGROUND'], {
				stdin: 'ignore',
				stdout: 'ignore',
				stderr: 'ignore',
			}),
		join(root, 'httpd_error.log'),
		'SIGTERM',
	);
}

/** A shipped nginx file made runnable: our socket, our ports, our certificate, no IPv6. */
function runnableShippedNginx(file: string, socket: string, ports: Ports, root: string): string {
	const cert = certificate(root);
	// root's media-rules copies (deploy/nginx.conf includes them): empty ones — this
	// drill is about body limits (the media gate: web_site_gate_drill)
	const rules = join(root, 'media_rules');
	mkdirSync(rules, { recursive: true });
	for (const name of ['media_protection.conf', 'media_protection_map.conf'])
		writeFileSync(join(rules, name), '# the drill serves no media\n');
	return (
		readFileSync(join(projectRoot, file), 'utf8')
			.replace(/\/etc\/nginx\/dedalo\/(?:dedalo|docker)\//g, `${rules}/`)
			.split('\n')
			.filter((line) => !/^\s*listen \[::\]/.test(line))
			.join('\n')
			.replace(/server unix:\/run\/dedalo\/dedalo_ts\.sock;/g, `server unix:${socket};`)
			// the docker site names its log files (the others log where nginx.conf says)
			.replace(/\/var\/log\/nginx\//g, `${root}/`)
			.replace(/^(\s*)listen 80( default_server)?;/gm, `$1listen 127.0.0.1:${ports.http}$2;`)
			.replace(/^(\s*)listen 443 ssl;/gm, `$1listen 127.0.0.1:${ports.https} ssl;`)
			.replace(/^(\s*)ssl_certificate\s+\S+;/gm, `$1ssl_certificate ${cert.fullchain};`)
			.replace(/^(\s*)ssl_certificate_key\s+\S+;/gm, `$1ssl_certificate_key ${cert.key};`)
			.replace(/@@SERVER_NAME@@/g, HOST)
			.replace(/^(\s*)root \/srv;/gm, `$1root ${root};`)
	);
}

/**
 * Is a shipped anchor still in `text`? One that ends in a port matches that whole port
 * only: the drill's own free port may BEGIN with it (`*:443` in `*:44321`).
 */
function stillNames(text: string, anchor: string): boolean {
	return text
		.split(anchor)
		.slice(1)
		.some((rest) => !(/\d$/.test(anchor) && /^\d/.test(rest)));
}

test('a leftover anchor is a whole port, never the start of the drill’s own', () => {
	expect(stillNames('<VirtualHost *:44321>', '*:443')).toBe(false);
	expect(stillNames('ProxyPass http://127.0.0.1:64812/', ':648')).toBe(false);
	expect(stillNames('<VirtualHost *:44321>\n<VirtualHost *:443>', '*:443')).toBe(true);
	expect(stillNames('DocumentRoot /var/www/empty2', '/var/www/empty')).toBe(true);
});

/**
 * deploy/apache.conf made runnable: the TLS vhost alone (the :80 redirect needs a
 * second Listen and proves nothing here) on `port`, our certificate (the
 * letsencrypt options include is the host's), our socket and scratch trees. The
 * body-limit block, the proxy rules and their order are the shipped bytes.
 */
function runnableShippedApache(
	socket: string,
	port: number,
	root: string,
	backend: ApacheBackend,
): string {
	const cert = certificate(root);
	mkdirSync(join(root, 'www', 'dedalo', 'media'), { recursive: true });
	mkdirSync(join(root, 'client'), { recursive: true });
	const rules = join(root, 'media_protection.conf');
	writeFileSync(rules, '# the drill serves no media\n');
	const shipped = readFileSync(join(projectRoot, 'deploy/apache.conf'), 'utf8');
	const out = shipped
		.replace(/<VirtualHost \*:80>[\s\S]*?<\/VirtualHost>\n/, '')
		.replace('<VirtualHost *:443>', `<VirtualHost *:${port}>`)
		.replace(/^(\s*)SSLCertificateFile\s+\S+$/m, `$1SSLCertificateFile ${cert.fullchain}`)
		.replace(/^(\s*)SSLCertificateKeyFile\s+\S+$/m, `$1SSLCertificateKeyFile ${cert.key}`)
		.replace(/^\s*Include \/etc\/letsencrypt\/\S+\n/m, '')
		.replace(/\/var\/www\/empty/g, join(root, 'www'))
		.replace(/\/run\/dedalo\/dedalo_ts\.sock/g, socket)
		.replace(/\/srv\/dedalo\/media/g, join(root, 'www', 'dedalo', 'media'))
		.replace(/\/opt\/dedalo\/master_dedalo\/client\/dedalo/g, join(root, 'client'))
		.replace(/\/var\/log\/apache2/g, root)
		// the root-owned media rules copy: an empty one (this drill is about body limits)
		.replace(/\/etc\/apache2\/dedalo\/dedalo\/media_protection\.conf/g, rules)
		// the instance's own backend (E4): its drill port, its drill secret include
		.replace(/127\.0\.0\.1:648\//g, `127.0.0.1:${backend.port}/`)
		.replace('/etc/apache2/dedalo/dedalo/frontend_secret.conf', backend.files.frontendSecret)
		// the name guard's regex form, then the plain name
		.replace(/dedalo\\\.example\\\.org/g, HOST.replaceAll('.', '\\.'))
		.replace(/dedalo\.example\.org/g, HOST);
	// every rewrite really happened (a renamed anchor in the shipped file must fail here, loudly)
	const directives = out
		.split('\n')
		.filter((line) => !/^\s*#/.test(line))
		.join('\n');
	for (const gone of [
		'*:80',
		'*:443',
		'/etc/letsencrypt',
		'/var/www/empty',
		'/run/dedalo/',
		'/etc/apache2',
		'example',
		':648',
	])
		expect(stillNames(directives, gone), `deploy/apache.conf still names ${gone}`).toBe(false);
	return out;
}

/**
 * deploy/apache-backend.conf made runnable (E4): our port, the local Apache's
 * modules, our socket, scratch trees, the drill secret — then the six
 * runnableBackendConf swaps. The routes and the secret check are the shipped bytes.
 */
function runnableShippedApacheBackend(
	socket: string,
	root: string,
	backend: ApacheBackend,
): string {
	const rules = join(root, 'media_protection.conf');
	const shipped = readFileSync(join(projectRoot, 'deploy/apache-backend.conf'), 'utf8');
	const named = shipped
		.replace('ServerRoot /etc/apache2/dedalo/dedalo\n', `ServerRoot ${backend.dir}\n`)
		.replace(/127\.0\.0\.1:648([\n>])/g, `127.0.0.1:${backend.port}$1`)
		.replace(/ \/usr\/lib\/apache2\/modules\//g, ` ${backend.moduleDir}/`)
		.replace('/etc/apache2/dedalo/dedalo/backend_secret.conf', backend.files.backendSecret)
		.replace(
			'/etc/apache2/dedalo/dedalo/publication/dedalo_media_publication.apache.conf',
			backend.files.publicationRules,
		)
		.replace(/\/etc\/apache2\/dedalo\/dedalo\/media_protection\.conf/g, rules)
		.replace(/\/run\/dedalo\/dedalo_ts\.sock/g, socket)
		.replace(/\/srv\/dedalo\/media/g, join(root, 'www', 'dedalo', 'media'))
		.replace(/\/opt\/dedalo\/master_dedalo\/client\/dedalo/g, join(root, 'client'))
		.replace(/dedalo\.example\.org/g, HOST);
	const out = runnableBackendConf(named, backend);
	const directives = out
		.split('\n')
		.filter((line) => !/^\s*#/.test(line))
		.join('\n');
	for (const gone of [
		'/etc/apache2',
		'/run/dedalo/',
		'/srv/dedalo',
		'/opt/dedalo',
		'example',
		':648',
	])
		expect(stillNames(directives, gone), `deploy/apache-backend.conf still names ${gone}`).toBe(
			false,
		);
	expect(directives).toContain(`LoadModule proxy_module ${backend.moduleDir}/mod_proxy.so`);
	return out;
}

// RCZ-148 (review S3 #3/#10): the upload split is case-SENSITIVE everywhere the proxy applies
// it — the engine's multipart branch is (src/server.ts), so a case-insensitive split hands a
// `Multipart/Form-Data` JSON request the upload zone and body limit. Every Content-Type match
// in every shipped conf and in both renders is judged; a planted `~*` or `#i` is red.
describe('(b2) the upload split matches the Content-Type case-sensitively, with the one pattern', () => {
	// SEC7-208 (48427fb7f7): nginx routes on `<method>:<Content-Type>`, so only a POST enters the
	// upload location. The pattern half is still UPLOAD_CONTENT_TYPE_PATTERN, case-sensitive.
	const NGINX_ROUTE_VALUE = '"${request_method}:${http_content_type}"';
	const NGINX_ROUTE_PATTERN = `^POST:${UPLOAD_CONTENT_TYPE_PATTERN.slice(1)}`;
	/** Every Content-Type match of an nginx or Apache text: operator or flags, pattern, and the one asked for. */
	interface Match {
		how: string;
		pattern: string;
		wanted: string;
	}
	const contentTypeMatches = (text: string): Match[] => [
		// nginx: an `if` on the route variable, or on the bare header (never enough: no method)
		...[
			...text.matchAll(/\$(?:dedalo_upload_route|http_content_type)\s+(!?~\*?)\s+"([^"]*)"/g),
		].map((m) => ({ how: m[1] ?? '', pattern: m[2] ?? '', wanted: NGINX_ROUTE_PATTERN })),
		...[...text.matchAll(/req\('Content-Type'\)\s*(!?=~)\s*m#([^#]*)#([a-z]*)/g)].map((m) => ({
			how: `${m[1] ?? ''}${m[3] ?? ''}`,
			pattern: m[2] ?? '',
			wanted: UPLOAD_CONTENT_TYPE_PATTERN,
		})),
	];
	const problems = (text: string): string[] => [
		...contentTypeMatches(text)
			.filter(({ how, pattern, wanted }) => !['~', '=~'].includes(how) || pattern !== wanted)
			.map(({ how, pattern }) => `${how} ${pattern}`),
		// what the route variable holds decides what the pattern judges
		...[...text.matchAll(/^\s*set \$dedalo_upload_route (.*);$/gm)]
			.filter((m) => m[1] !== NGINX_ROUTE_VALUE)
			.map((m) => `route = ${m[1]}`),
	];
	const texts = (): { name: string; text: string }[] => [
		...deployProxyConfs().map((file) => ({
			name: file,
			text: readFileSync(join(projectRoot, file), 'utf8'),
		})),
		{
			name: 'render: nginx split',
			text: nginxUploadSplitLines('\t', DEFAULT_PROXY_LIMITS).join('\n'),
		},
		{
			name: 'render: Apache limits',
			text: apacheBodyLimitLines('\t', DEFAULT_PROXY_LIMITS).join('\n'),
		},
	];

	test('every Content-Type match is case-sensitive and is UPLOAD_CONTENT_TYPE_PATTERN', () => {
		const all = texts();
		const sites = all.flatMap(({ text }) => contentTypeMatches(text));
		// the shipped nginx confs (3+), the Apache conf and both renders each carry one
		expect(sites.length).toBeGreaterThanOrEqual(6);
		const found = all.flatMap(({ name, text }) => problems(text).map((line) => `${name}: ${line}`));
		expect(found).toEqual([]);
	});

	test('controls: a case-insensitive operator, an `i` flag, another pattern or a lost method is caught', () => {
		const nginx = nginxUploadSplitLines('\t', DEFAULT_PROXY_LIMITS).join('\n');
		const apache = apacheBodyLimitLines('\t', DEFAULT_PROXY_LIMITS).join('\n');
		expect(
			problems(nginx.replace('$dedalo_upload_route ~ "', '$dedalo_upload_route ~* "')),
		).toHaveLength(1);
		expect(
			problems(
				apache.replace(`m#${UPLOAD_CONTENT_TYPE_PATTERN}#`, `m#${UPLOAD_CONTENT_TYPE_PATTERN}#i`),
			),
		).toHaveLength(1);
		expect(problems(nginx.replace('multipart/form-data"', 'multipart/"'))).toHaveLength(1);
		// SEC7-208: any method, by the pattern, by the bare header, or by the variable's value
		expect(problems(nginx.replace('"^POST:', '"^[A-Z]+:'))).toHaveLength(1);
		expect(
			problems(
				nginx.replace(
					`$dedalo_upload_route ~ "${NGINX_ROUTE_PATTERN}"`,
					`$http_content_type ~ "${UPLOAD_CONTENT_TYPE_PATTERN}"`,
				),
			),
		).toHaveLength(1);
		expect(problems(nginx.replace('${request_method}:', 'POST:'))).toHaveLength(1);
	});

	test('the pattern itself: only a Content-Type that BEGINS with the lower-case type is an upload', () => {
		const upload = new RegExp(UPLOAD_CONTENT_TYPE_PATTERN);
		const corpus: [string, boolean][] = [
			['multipart/form-data; boundary=x', true],
			['Multipart/Form-Data; boundary=x', false],
			['MULTIPART/FORM-DATA; boundary=x', false],
			['text/plain; x=multipart/form-data', false],
			['application/json', false],
		];
		expect(corpus.map(([type]) => [type, upload.test(type)])).toEqual(corpus);
	});
});

describe('(c) the liveness probe trusts only its own backend (#7)', () => {
	test('a foreign listener on the raced port is a PortRace, never "up"', async () => {
		const foreign = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('ok') });
		const backend = startBackend(join(SOCKET_DIR, 'fr.sock'));
		const standIn = Bun.spawn(['sleep', '30'], {
			stdin: 'ignore',
			stdout: 'ignore',
			stderr: 'ignore',
		});
		try {
			const target = {
				port: foreign.port as number,
				tls: false,
				backend,
				caps: DEFAULT_BODY_CAPS,
				internalProbe: false,
			};
			const outcome = await waitUp(target, standIn, join(DIR, 'none.log')).then(
				() => 'up',
				(error: unknown) => (error instanceof PortRace ? 'race' : String(error)),
			);
			expect(outcome).toBe('race');
			expect(backend.probes.size).toBe(0);
		} finally {
			standIn.kill('SIGKILL');
			backend.stop();
			foreign.stop(true);
		}
	});
});

const nginxMissing = NGINX === null || OPENSSL === null;
describe.skipIf(nginxMissing && !LINUX)('(c) a real nginx enforces the derived limits', () => {
	test('nginx + openssl are present (required on Linux)', () => {
		expect(nginxMissing ? 'nginx/openssl missing on PATH' : 'present').toBe('present');
	});

	for (const [label, caps] of [
		['defaults', DEFAULT_BODY_CAPS],
		['a raised key', RAISED],
	] as const) {
		test(`the installer's render (${label})`, async () => {
			const root = join(DIR, `nginx_render_${caps.jsonAuthBytes}`);
			const socket = join(SOCKET_DIR, `r${caps.jsonAuthBytes / MIB}.sock`);
			const backend = startBackend(socket);
			try {
				await onFreshPorts(async (ports) => {
					mkdirSync(root, { recursive: true });
					const site = renderNginxSite(siteInput(root, ports, socket, caps))
						.split('\n')
						.filter((line) => !/^\s*listen \[::\]/.test(line))
						.join('\n');
					const target = { port: ports.https, tls: true, backend, caps, internalProbe: true };
					await nginxDrill(root, site, target);
				});
			} finally {
				backend.stop();
			}
		}, 90_000);
	}

	for (const file of deployProxyConfs().filter((name) => name.includes('nginx'))) {
		test(`the shipped ${file}`, async () => {
			const root = join(DIR, file.replace(/\W/g, '_'));
			const socket = join(SOCKET_DIR, `${count(file, '.')}${file.length}.sock`);
			const backend = startBackend(socket);
			try {
				await onFreshPorts(async (ports) => {
					mkdirSync(root, { recursive: true });
					const site = runnableShippedNginx(file, socket, ports, root);
					// the API server is the TLS one where the file has one, else the plain one
					const tls = /listen 127\.0\.0\.1:\d+ ssl;/.test(site);
					const port = tls ? ports.https : ports.http;
					const target = { port, tls, backend, caps: DEFAULT_BODY_CAPS, internalProbe: true };
					await nginxDrill(root, site, target);
				});
			} finally {
				backend.stop();
			}
		}, 90_000);
	}
});

const apacheMissing = APXS === null || OPENSSL === null;
describe.skipIf(apacheMissing && !LINUX)('(c) a real Apache enforces the derived limits', () => {
	test('apxs (Apache) + openssl are present (required on Linux)', () => {
		expect(apacheMissing ? 'apxs/openssl missing on PATH' : 'present').toBe('present');
	});

	for (const [label, caps] of [
		['defaults', DEFAULT_BODY_CAPS],
		['a raised key', RAISED],
	] as const) {
		test(`the installer's render (${label})`, async () => {
			const root = join(DIR, `apache_render_${caps.jsonAuthBytes}`);
			const socket = join(SOCKET_DIR, `a${caps.jsonAuthBytes / MIB}.sock`);
			const backend = startBackend(socket);
			try {
				await onFreshPorts(async (ports) => {
					mkdirSync(root, { recursive: true });
					const input = siteInput(root, ports, socket, caps);
					const own = instanceBackendOf(root, input.paths.instance);
					const site = renderApacheSite(input, own);
					const target = { port: ports.https, tls: true, backend, caps, internalProbe: false };
					await apacheDrill(root, site, target, [], {
						conf: runnableBackendConf(renderApacheBackend(input, own), own),
						backend: own,
					});
				});
			} finally {
				backend.stop();
			}
		}, 90_000);
	}

	test('the shipped deploy/apache.conf', async () => {
		const root = join(DIR, 'apache_shipped');
		const socket = join(SOCKET_DIR, 'as.sock');
		const backend = startBackend(socket);
		try {
			await onFreshPorts(async (ports) => {
				mkdirSync(root, { recursive: true });
				const own = instanceBackendOf(root, 'dedalo');
				const site = runnableShippedApache(socket, ports.https, root, own);
				const target = {
					port: ports.https,
					tls: true,
					backend,
					caps: DEFAULT_BODY_CAPS,
					internalProbe: false,
				};
				// the shipped vhost speaks h2 (Protocols h2 http/1.1): its module, as on a host
				await apacheDrill(root, site, target, ['http2'], {
					conf: runnableShippedApacheBackend(socket, root, own),
					backend: own,
				});
			});
		} finally {
			backend.stop();
		}
	}, 90_000);
});

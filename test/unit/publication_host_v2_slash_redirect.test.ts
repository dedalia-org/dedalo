/**
 * THE v2 MOUNT PATH WITHOUT ITS SLASH, UNDER A REAL WEB SERVER (C10 S2).
 *
 * `https://<site>/dedalo/publication/server_api/v2` answered 404: both generated web includes
 * (publication/host_agent/src/provision/render/web_include.ts) on Apache matched only
 * `<v2 path>/…`, so the bare path fell through to the site. The Apache include now sends it to
 * `<v2 path>/` with a 301, the query kept; nginx does so by itself for a proxied prefix location
 * ending in `/` — the nginx legs pin that measured behaviour (a renderer change or an nginx that
 * stops doing it turns them red).
 *
 * What a text check cannot prove: that the server, with the include as rendered, really answers
 * that way and still proxies `<v2 path>/` to v2. So the include is rendered for a v2-only site
 * whose v2 is a scratch Bun server on a unix socket (echoing the path it was asked — v2 listens on
 * its socket since RCZ-049, so this also proves the rendered `ProxyPass unix:…|http://localhost…`
 * and `proxy_pass http://unix:…:…` forms really reach it), loaded into a scratch
 * nginx and a scratch Apache (scripts/lib/web_server_harness.ts main confs, the caller's uid,
 * loopback), and both are asked:
 *   - `<v2>?lang=lg-spa`  → 301, Location `<v2>/?lang=lg-spa`;
 *   - `<v2>/`             → v2's own answer, with the path unchanged (BASE_PATH);
 *   - `<v2>x`             → not redirected (only the exact path is).
 *
 * nginx / Apache (apxs) are REQUIRED on Linux (the CI image carries both): missing → RED, naming
 * it. On another platform a missing server is a skip with its reason.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { derive, type HostDeclaration } from '../../publication/host_agent/src/provision/layout.ts';
import {
	apacheWebInclude,
	nginxWebInclude,
} from '../../publication/host_agent/src/provision/render/web_include.ts';
import { apacheBinary, apacheMainConf, freePort } from '../../scripts/lib/web_server_harness.ts';

const LINUX = process.platform === 'linux';
const NGINX =
	Bun.which('nginx') ?? Bun.which('nginx', { PATH: '/usr/sbin:/usr/local/sbin:/opt/homebrew/bin' });
const APXS =
	Bun.which('apxs') ?? Bun.which('apxs', { PATH: '/usr/bin:/usr/sbin:/opt/homebrew/bin' });

// Short: a unix socket path is at most ~103 bytes, and macOS's tmpdir() is long.
const DIR = mkdtempSync(join(tmpdir(), 'v2s-'));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

const V2 = '/museo/api/v2';

/** A v2-only site; its state root (the media-rules include) is scratch. */
function layoutFor(server: 'apache' | 'nginx', root: string) {
	const declaration: HostDeclaration = {
		instance: 'test',
		listen: { kind: 'unix' },
		agent_user: 'dedalo-pubhost',
		engine_group: 'dedalo',
		agent_dir: '/opt/dedalo/publication/host_agent',
		web:
			server === 'apache'
				? { server: 'apache', unit: 'apache2' }
				: { server: 'nginx', unit: 'nginx' },
		state_root: join(root, 'state'),
		media: { mode: 'shared', root: '/mnt/dedalo_media' },
		bun_bin: '/usr/local/bin/bun',
		v2: {
			unit: 'dedalo-publication-api-v2',
			user: 'dedalo-api-v2',
			group: 'dedalo-api-v2',
			health_url: 'http://localhost/health',
		},
		site: { domain: 'museum.example.org', os_family: 'debian', api_paths: { v2: V2 } },
	} as HostDeclaration;
	return derive(declaration);
}

/**
 * The include as rendered, with ONE substitution: the production socket path (under /run, not
 * creatable here) becomes the scratch v2's socket. Every other byte is the renderer's.
 */
function includeOn(render: string, layout: ReturnType<typeof layoutFor>, socket: string): string {
	const live = layout.v2.sockets.live;
	if (!render.includes(live)) throw new Error(`the rendered include names no ${live}`);
	return render.replaceAll(live, socket);
}

/** The scratch v2 on a unix socket: answers every request with the path and query it was asked. */
function fakeV2(socket: string) {
	return Bun.serve({
		unix: socket,
		fetch: (request) => {
			const url = new URL(request.url);
			return new Response(`v2 ${url.pathname}${url.search}`);
		},
	});
}

async function waitUp(base: string, log: string): Promise<void> {
	for (let i = 0; i < 100; i++) {
		try {
			await fetch(`${base}/`, { redirect: 'manual' });
			return;
		} catch {
			await Bun.sleep(100);
		}
	}
	let tail = '';
	try {
		tail = readFileSync(log, 'utf8').slice(-2000);
	} catch {}
	throw new Error(`the scratch web server at ${base} never answered: ${tail}`);
}

async function legs(base: string): Promise<void> {
	const bare = await fetch(`${base}${V2}?lang=lg-spa`, { redirect: 'manual' });
	expect(bare.status).toBe(301);
	expect(new URL(bare.headers.get('location') ?? '', base).pathname).toBe(`${V2}/`);
	expect(new URL(bare.headers.get('location') ?? '', base).search).toBe('?lang=lg-spa');

	const slashed = await fetch(`${base}${V2}/`, { redirect: 'manual' });
	expect(slashed.status).toBe(200);
	expect(await slashed.text()).toBe(`v2 ${V2}/`);

	const followed = await fetch(`${base}${V2}`);
	expect(await followed.text()).toBe(`v2 ${V2}/`);

	const other = await fetch(`${base}${V2}x`, { redirect: 'manual' });
	expect(other.status).not.toBe(301);
}

const nginxMissing = NGINX === null;
describe.skipIf(nginxMissing && !LINUX)('nginx: <v2> without its slash → 301 <v2>/', () => {
	test('nginx is present (required on Linux)', () => {
		expect(nginxMissing ? 'nginx missing on PATH' : 'present').toBe('present');
	});

	test('the rendered include, loaded by nginx: 301 with the query, the slashed path proxied unchanged', async () => {
		const root = join(DIR, 'nginx');
		const tmp = join(root, 'nginx_tmp');
		mkdirSync(tmp, { recursive: true });
		const socket = join(root, 'v2.sock');
		const port = freePort();
		const layout = layoutFor('nginx', root);
		writeFileSync(join(root, 'web.nginx.conf'), includeOn(nginxWebInclude(layout), layout, socket));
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
				// HOSTILE: a site regex location that would take any path ending like the mount
				`\tserver { listen 127.0.0.1:${port}; server_name 127.0.0.1; root ${root};`,
				'\t\tlocation ~ /v2$ { return 404; }',
				`\t\tinclude ${root}/web.nginx.conf; }`,
				'}',
				'',
			].join('\n'),
		);
		const v2 = fakeV2(socket);
		const server = Bun.spawn([NGINX as string, '-p', root, '-c', join(root, 'nginx.conf')], {
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
		});
		try {
			await waitUp(`http://127.0.0.1:${port}`, join(root, 'nginx_error.log'));
			await legs(`http://127.0.0.1:${port}`);
		} finally {
			server.kill('SIGQUIT');
			await server.exited;
			v2.stop(true);
		}
	}, 30_000);
});

const apacheMissing = APXS === null;
describe.skipIf(apacheMissing && !LINUX)('Apache: <v2> without its slash → 301 <v2>/', () => {
	test('apxs (Apache) is present (required on Linux)', () => {
		expect(apacheMissing ? 'apxs missing on PATH' : 'present').toBe('present');
	});

	test('the rendered include, loaded by Apache: 301 with the query, the slashed path proxied unchanged', async () => {
		const root = join(DIR, 'apache');
		mkdirSync(join(root, 'www'), { recursive: true });
		const socket = join(root, 'v2.sock');
		const port = freePort();
		const layout = layoutFor('apache', root);
		writeFileSync(
			join(root, 'web.apache.conf'),
			includeOn(apacheWebInclude(layout), layout, socket),
		);
		writeFileSync(
			join(root, 'httpd.conf'),
			apacheMainConf(root, port, join(root, 'web.apache.conf'), false, {
				modules: ['proxy', 'proxy_http'],
			}),
		);
		const v2 = fakeV2(socket);
		const server = Bun.spawn(
			[apacheBinary(), '-d', root, '-f', join(root, 'httpd.conf'), '-DFOREGROUND'],
			{
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
			},
		);
		try {
			await waitUp(`http://127.0.0.1:${port}`, join(root, 'httpd_error.log'));
			await legs(`http://127.0.0.1:${port}`);
		} finally {
			server.kill('SIGTERM');
			await server.exited;
			v2.stop(true);
		}
	}, 30_000);
});

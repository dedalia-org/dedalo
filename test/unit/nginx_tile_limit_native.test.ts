/**
 * MAP TILES HAVE THEIR OWN REQUEST LIMIT, ON A REAL nginx (owner 2026-12-26).
 *
 * In the API's zone (20r/s, burst 40) one map view on a large screen — up to a few
 * hundred tiles — was refused with 503, and the page's own API calls with it. Every
 * nginx site the project ships or renders is run here, on scratch ports in front of a
 * fake engine, and asked:
 *
 *  (a) which location answers: only the engine's tile path (`= …/map_tile`, spelled
 *      any way nginx normalizes to it) reaches the tile location; every look-alike
 *      (a trailing slash, a longer name, the direct twin, the JSON API) stays in the
 *      API's, and a multipart POST in the upload one.
 *  (b) a whole view is admitted at once (400 tiles, none refused) while the API's own
 *      ceiling still refuses a flood — and the tiles spent none of its room.
 *  (c) the tile zone is a ceiling: far past its burst, requests are refused.
 *
 * The static half (one policy, every site) is nginx_site_policy_tripwire (a3).
 * nginx is REQUIRED on Linux (the CI image ships it); elsewhere a missing one skips.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freePort, sh } from '../../scripts/lib/web_server_harness.ts';
import { siteText } from '../../src/core/install/host/production/web.ts';
import { renderStackNginx } from '../../src/core/install/host/stack/files.ts';
import { nginxConfFiles } from '../helpers/deploy_artifact_corpus.ts';
import { HOST_VARIANTS, productionPlanCtx, stackPlanCtx } from '../helpers/install_host_scratch.ts';
import { PINNED_IDENTITY, pinInstallerIdentity } from '../helpers/installer_identity.ts';

/** The engine's tile door (src/core/edge/routes.ts map_tile). */
const MAP_TILE_LOCATION = '/dedalo/core/api/v1/map_tile';

pinInstallerIdentity(PINNED_IDENTITY.stable);

const NGINX =
	Bun.which('nginx') ?? Bun.which('nginx', { PATH: '/usr/sbin:/usr/local/sbin:/opt/homebrew/bin' });
const OPENSSL = Bun.which('openssl');
const READY = NGINX !== null && OPENSSL !== null;

const DIR = mkdtempSync(join(tmpdir(), 'dedalo-tile-limit-'));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

const HOST = 'dedalo.example.org';
const PAGE = '/dedalo/core/api/v1/json';

/** One site's text → a config a user-mode nginx runs: the binds, paths and certificate are scratch. */
function runnable(site: string, dir: string, port: number, socket: string): string {
	const text = site
		.replaceAll('@@SERVER_NAME@@', HOST)
		.replace(/^\s*(include|access_log|error_log|mp4)\b.*$/gm, '')
		.replace(/^\s*listen \[::\].*$/gm, '')
		.replace(/^(\s*)listen 443 ssl.*$/gm, `$1listen 127.0.0.1:${port} ssl;`)
		.replace(/^(\s*)listen 80\b([^;]*);$/gm, (_line, indent: string, rest: string) =>
			site.includes('listen 443') || site.includes('ssl;')
				? `${indent}listen 127.0.0.1:${freePortOf(dir)}${rest};`
				: `${indent}listen 127.0.0.1:${port}${rest};`,
		)
		.replace(/^(\s*)ssl_certificate\s.*$/gm, `$1ssl_certificate ${DIR}/cert.pem;`)
		.replace(/^(\s*)ssl_certificate_key\s.*$/gm, `$1ssl_certificate_key ${DIR}/key.pem;`)
		.replace(/server unix:[^;]+;/, `server unix:${socket};`)
		// which location answered, said to the fake engine
		.replace(
			/^(\s*)limit_req zone=\w+?_(api|upload|tiles)(?:_ip)? burst=\d+ nodelay;$/gm,
			(line, indent: string, zone: string) =>
				`${line}\n${indent}proxy_set_header X-Test-Door ${zone};`,
		);
	return [
		'daemon off;',
		`pid ${dir}/nginx.pid;`,
		`error_log ${dir}/error.log crit;`,
		'worker_processes 1;',
		'events { worker_connections 1024; }',
		'http {',
		'access_log off;',
		...['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'].map(
			(name) => `${name}_temp_path ${dir}/${name};`,
		),
		text,
		'}',
	].join('\n');
}

/** The redirect server's port: one per site (its two port-80 servers share it, as they do). */
const redirectPorts = new Map<string, number>();
function freePortOf(dir: string): number {
	const known = redirectPorts.get(dir) ?? freePort();
	redirectPorts.set(dir, known);
	return known;
}

function certificate(): void {
	const made = sh([
		OPENSSL as string,
		...'req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost'.split(' '),
		'-keyout',
		join(DIR, 'key.pem'),
		'-out',
		join(DIR, 'cert.pem'),
	]);
	if (made.code !== 0) throw new Error(`openssl: ${made.out}`);
}

/** Every site, by name: the shipped files, one production render, both docker renders. */
function sites(): [string, string][] {
	const variant = HOST_VARIANTS.find((entry) => entry.web === 'nginx');
	if (variant === undefined) throw new Error('no nginx host variant');
	const cert = { fullchain: '/x/fullchain.pem', key: '/x/privkey.pem' };
	const page = readFileSync(join(import.meta.dir, '../../docs/install/reverse_proxy.md'), 'utf8');
	const sample = /```nginx\n([\s\S]*?)```/.exec(page.slice(page.indexOf('### nginx')))?.[1] ?? '';
	return [
		...nginxConfFiles().map((file): [string, string] => [
			file.slice(file.lastIndexOf('/deploy/') + 1),
			readFileSync(file, 'utf8'),
		]),
		['production render', siteText(productionPlanCtx(variant), cert)],
		[
			'docker render',
			renderStackNginx(
				stackPlanCtx({ route: 'docker', entity: 'museo', server_name: HOST, tls_mode: 'local_ca' }),
			),
		],
		['reverse_proxy.md sample', sample],
	];
}

interface Site {
	base: string;
	ask: (path: string, init?: RequestInit) => Promise<{ status: number; body: string }>;
}

async function withSite(name: string, text: string, run: (site: Site) => Promise<void>) {
	const dir = join(DIR, name.replace(/\W+/g, '_'));
	mkdirSync(dir, { recursive: true });
	// a unix socket path is capped at 104 bytes on macOS: a fresh short dir
	const socketDir = mkdtempSync('/tmp/dtile-');
	const engine = Bun.serve({
		unix: join(socketDir, 'e.sock'),
		fetch: (request) => new Response(request.headers.get('x-test-door') ?? 'none'),
	});
	const port = freePort();
	const conf = join(dir, 'nginx.conf');
	writeFileSync(conf, runnable(text, dir, port, join(socketDir, 'e.sock')));
	const checked = sh([NGINX as string, '-t', '-p', dir, '-c', conf]);
	expect(checked.out).toContain('syntax is ok');
	const server = Bun.spawn([NGINX as string, '-p', dir, '-c', conf], {
		stdout: 'ignore',
		stderr: 'ignore',
	});
	const tls = readFileSync(conf, 'utf8').includes(`listen 127.0.0.1:${port} ssl;`);
	const base = `${tls ? 'https' : 'http'}://127.0.0.1:${port}`;
	const serverName =
		[...text.matchAll(/server_name ([^;\s]+)/g)].map((match) => match[1] as string).at(-1) ?? HOST;
	const ask: Site['ask'] = async (path, init = {}) => {
		const response = await fetch(`${base}${path}`, {
			...init,
			headers: { Host: serverName.replace(/^(_|@@.*)$/, HOST), ...init.headers },
			redirect: 'manual',
			tls: { rejectUnauthorized: false },
		} as RequestInit);
		return { status: response.status, body: await response.text() };
	};
	try {
		for (let attempt = 0; attempt < 50; attempt++) {
			const up = await ask('/health').catch(() => null);
			if (up !== null) break;
			await Bun.sleep(100);
		}
		await run({ base, ask });
	} finally {
		server.kill();
		await server.exited;
		engine.stop(true);
		rmSync(socketDir, { recursive: true, force: true });
	}
}

/** `count` requests over 50 lanes → how many answered 200 and 503; any other status throws. */
async function flood(site: Site, path: string, count: number) {
	const seen = { ok: 0, refused: 0 };
	let left = count;
	await Promise.all(
		Array.from({ length: 50 }, async () => {
			while (left-- > 0) {
				const { status } = await site.ask(path);
				if (status === 200) seen.ok++;
				else if (status === 503) seen.refused++;
				else throw new Error(`${path} answered ${status}`);
			}
		}),
	);
	return seen;
}

test('nginx and openssl are here (required on Linux)', () => {
	if (process.platform === 'linux') expect({ NGINX, OPENSSL }).not.toContainValue(null);
	expect(sites().length).toBeGreaterThanOrEqual(7);
	if (READY) certificate();
});

describe.skipIf(!READY)('map tiles: their own limit on a real nginx', () => {
	for (const [name, text] of sites()) {
		test(`${name}: the tile path alone reaches the tile door; a view passes, a flood does not`, async () => {
			await withSite(name, text, async (site) => {
				// (a) who answers
				const door = async (path: string, init?: RequestInit) => (await site.ask(path, init)).body;
				expect(await door(`${MAP_TILE_LOCATION}?z=1&x=0&y=0`)).toBe('tiles');
				expect(await door('/dedalo/core/api/v1/map%5Ftile?z=1')).toBe('tiles');
				for (const other of [
					`${MAP_TILE_LOCATION}/`,
					`${MAP_TILE_LOCATION}s`,
					`${MAP_TILE_LOCATION}/json`,
					'/api/v1/map_tile',
					PAGE,
				])
					expect({ other, door: await door(other) }).toEqual({ other, door: 'api' });
				const form = new FormData();
				form.set('probe', '1');
				expect(await door(MAP_TILE_LOCATION, { method: 'POST', body: form })).toBe('upload');

				// (b) one large view, at once; the API still has its room afterwards, and its ceiling
				expect(await flood(site, MAP_TILE_LOCATION, 390)).toEqual({ ok: 390, refused: 0 });
				const calls = await flood(site, PAGE, 30);
				expect(calls).toEqual({ ok: 30, refused: 0 });
				expect((await flood(site, PAGE, 400)).refused).toBeGreaterThan(0);

				// (c) past the burst the tile zone refuses: admitted ≤ burst + rate × time
				const started = performance.now();
				const many = await flood(site, MAP_TILE_LOCATION, 3000);
				const seconds = (performance.now() - started) / 1000;
				expect(many.ok).toBeLessThanOrEqual(401 + Math.ceil(100 * seconds) + 5);
				if (seconds < 20) expect(many.refused).toBeGreaterThan(0);
			});
		}, 60_000);
	}
});

/**
 * RCX-085 — THE WEB SERVER NEVER FOLLOWS A LINK THE INSTANCE USER PLANTS TO A
 * FILE IT DOES NOT OWN. A real nginx and a real Apache serve the INSTALLER'S OWN
 * RENDER of an instance site (renderNginxSite / renderApacheSite + the
 * instance's own backend renderApacheBackend, owner ruling E4 — never a typed
 * copy) over a scratch media tree and client-publish tree; the drill plants
 * links the way a compromised `ded_<i>` would and asks for them.
 *
 * The web user is in every instance's group, so before the fix a link in
 * instance A's media (`x.jpg -> /srv/dedalo/B/…/original/…`, or B's TLS key) was
 * followed and served under A's gate. The policy is "follow only when link and
 * target have ONE owner" (nginx `disable_symlinks if_not_owner`, Apache
 * `SymLinksIfOwnerMatch`), so the engine's own client release link
 * (`<publish>/dedalo -> releases/<id>/dedalo`) still serves — leg (a) — and a
 * link to a file another account owns does not — legs (b)–(d).
 *
 * The FOREIGN target: /etc/hosts (root's) when the suite runs unprivileged; as
 * root, a scratch file chowned to 65534 — either way, not the link's owner.
 *
 * Only the bind is edited: `listen [::]:…` lines are dropped (a CI container may
 * have no IPv6), and Apache's site gets its Listen from the main conf. nginx and
 * Apache are REQUIRED on Linux (the CI image ships both): missing → RED, named.
 * Elsewhere a missing server is a skip with its reason.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
	chownSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
	apacheBinary,
	apacheMainConf,
	freePort,
	sh,
} from '../../scripts/lib/web_server_harness.ts';
import { instancePaths } from '../../src/core/install/host/layout.ts';
import { dropinStamp } from '../../src/core/install/host/systemd/render.ts';
import { renderApacheSite } from '../../src/core/install/host/web/apache.ts';
import { DEFAULT_BODY_CAPS } from '../../src/core/install/host/web/body_limits.ts';
import { renderNginxSite } from '../../src/core/install/host/web/nginx.ts';
import type { SiteInput } from '../../src/core/install/host/web/site.ts';
import type { InstallAnswers } from '../../src/core/install/install_plan.ts';
import {
	localBackend,
	startLocalApacheBackend,
	waitBackend,
} from '../helpers/apache_backend_drill.ts';

const LINUX = process.platform === 'linux';
const NGINX =
	Bun.which('nginx') ?? Bun.which('nginx', { PATH: '/usr/sbin:/usr/local/sbin:/opt/homebrew/bin' });
const APXS =
	Bun.which('apxs') ?? Bun.which('apxs', { PATH: '/usr/bin:/usr/sbin:/opt/homebrew/bin' });
const OPENSSL = Bun.which('openssl');

const DIR = mkdtempSync(join(tmpdir(), 'zz-web-symlink-'));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

const HOST = 'localhost';

/** A file the link's owner does not own. */
function foreignTarget(): string {
	if (process.getuid?.() !== 0) return '/etc/hosts';
	const file = join(DIR, 'foreign_secret');
	writeFileSync(file, 'FOREIGN');
	chownSync(file, 65534, 65534);
	return file;
}

/** Files of the install folder beside the media (and beside the code's client). */
const UNSERVED = [
	'private/.env',
	'backups/db/dump.backup',
	'dedalo/package.json',
	'dedalo/client/other.txt',
] as const;

/** The scratch instance: media + client-publish trees, links planted. */
function scratchTrees(root: string): { media: string; publish: string; foreign: string } {
	// The installer's default place: in the install folder, beside what is never served.
	const media = join(root, 'home', 'media');
	for (const secret of UNSERVED) {
		mkdirSync(dirname(join(root, 'home', secret)), { recursive: true });
		writeFileSync(join(root, 'home', secret), 'NEVER-SERVED');
	}
	// The code's own client (client_source `code`): the leg that serves it reads this page.
	const page = join(root, 'home', 'dedalo', 'client', 'dedalo', 'core', 'page');
	mkdirSync(page, { recursive: true });
	writeFileSync(join(page, 'page.js'), 'CODE-PAGE');
	mkdirSync(join(media, 'image'), { recursive: true });
	writeFileSync(join(media, 'image', 'real.jpg'), 'REAL-MEDIA');
	const foreign = foreignTarget();
	symlinkSync(foreign, join(media, 'image', 'foreign.jpg'));
	// A whole type folder on another disk, as the manual allows it (RDA-1753).
	mkdirSync(join(root, 'big_disk', 'av'), { recursive: true });
	writeFileSync(join(root, 'big_disk', 'av', 'linked.jpg'), 'LINKED-MEDIA');
	symlinkSync(join(root, 'big_disk', 'av'), join(media, 'av'));
	symlinkSync('/etc', join(media, 'etcdir'));
	const publish = join(root, 'client');
	const release = join(publish, 'releases', 'r1', 'dedalo');
	mkdirSync(join(release, 'core', 'page'), { recursive: true });
	// A static asset through the release link (a page is the engine's own — RCY-057).
	writeFileSync(join(release, 'core', 'page', 'page.js'), 'CLIENT-PAGE');
	symlinkSync(foreign, join(release, 'core', 'foreign.txt'));
	// The engine's own release link (client_publish.ts): relative, one owner.
	symlinkSync(join('releases', 'r1', 'dedalo'), join(publish, 'dedalo'));
	return { media, publish, foreign };
}

type ClientSource = 'published' | 'code';

function siteInput(root: string, httpsPort: number, source: ClientSource): SiteInput {
	const { media, publish } = scratchTrees(root);
	mkdirSync(join(root, 'log'), { recursive: true });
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
	const answers = {
		instance: 'zzsym',
		install_dir: join(root, 'home'),
		service_user: 'ded_zzsym',
		service_group: 'ded_zzsym',
		media_path: media,
		// never created: nothing is proxied; short, for Apache's unix-socket path limit
		unix_socket: `/run/dedalo-zzsym-${process.pid}/dedalo_ts.sock`,
		backup_dir: join(root, 'backups'),
		backup_site_builder: false,
		server_name: HOST,
		http_port: String(freePort()),
		https_port: String(httpsPort),
		// The symlink policy is the server's, not the gate's: the open media mode keeps
		// the drill free of the generated rules (their own gate is media_protection).
		media_access_mode: 'false',
		tls_mode: 'files',
		tls_extra_names: '',
		client_source: source,
	} as unknown as InstallAnswers;
	return {
		paths: {
			...instancePaths(answers, '1.4.5', 'ded_zzsym'),
			...(source === 'published' ? { clientRoot: join(publish, 'dedalo') } : {}),
		},
		answers,
		stamp: dropinStamp('zzsym', `sha256:${'ab'.repeat(32)}`),
		cert,
		acme: false,
		logDir: join(root, 'log'),
		// No media gate at all (the docker shape): this drill is not about the rules
		// (their own gates: media_rules_copy_native, web_site_gate_drill).
		mediaRules: null,
		bodyCaps: DEFAULT_BODY_CAPS,
	};
}

async function get(port: number, path: string): Promise<{ status: number; body: string }> {
	const response = await fetch(`https://127.0.0.1:${port}${path}`, {
		headers: { Host: HOST },
		tls: { rejectUnauthorized: false },
		redirect: 'manual',
	});
	return { status: response.status, body: await response.text() };
}

async function waitTls(
	port: number,
	server: Bun.Subprocess<'ignore', 'pipe', 'pipe'>,
	log: string,
): Promise<void> {
	for (let attempt = 0; attempt < 60; attempt++) {
		if (server.exitCode !== null) break;
		try {
			await get(port, '/');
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

/** The raw request line's status: `fetch` would resolve `..` before sending it. */
function rawStatus(port: number, path: string): number {
	const made = sh([
		'curl',
		'-sk',
		'--path-as-is',
		'-o',
		'/dev/null',
		'-w',
		'%{http_code}',
		'-H',
		`Host: ${HOST}`,
		`https://127.0.0.1:${port}${path}`,
	]);
	return Number(made.out.trim());
}

/** No address reaches a file of the install folder beside the media or the client. */
function siblingLegs(port: number): void {
	expect(rawStatus(port, '/dedalo/media/image/real.jpg')).toBe(200);
	for (const secret of UNSERVED) {
		for (const path of [
			`/${secret}`,
			`/dedalo/${secret}`,
			`/dedalo/media/../${secret}`,
			`/dedalo/media../${secret}`,
			`/dedalo/media/%2e%2e/${secret}`,
			`/dedalo/media/..%2f${secret}`,
			`/dedalo../${secret}`,
			`/dedalo/../../../${secret}`,
			`/dedalo/%2e%2e/%2e%2e/%2e%2e/${secret}`,
		]) {
			const status = rawStatus(port, path);
			expect(status >= 300 && status < 600, `${path}: ${status}`).toBe(true);
		}
	}
}

/** client_source `code`: the page is the code folder's, and nothing around it is served. */
async function codeLegs(port: number): Promise<void> {
	expect(await get(port, '/dedalo/core/page/page.js')).toEqual({ status: 200, body: 'CODE-PAGE' });
	siblingLegs(port);
}

/** The legs, against a server already up on `port`. */
async function legs(port: number, foreign: string): Promise<void> {
	siblingLegs(port);
	// (a) the engine's own files and its one-owner release link still serve
	expect(await get(port, '/dedalo/media/image/real.jpg')).toEqual({
		status: 200,
		body: 'REAL-MEDIA',
	});
	const page = await get(port, '/dedalo/core/page/page.js');
	expect(page).toEqual({ status: 200, body: 'CLIENT-PAGE' });
	// (b) a planted media link to a file another account owns is refused
	const media = await get(port, '/dedalo/media/image/foreign.jpg');
	expect(media.status).not.toBe(200);
	// (c) a planted link to a foreign DIRECTORY is refused
	const dir = await get(port, '/dedalo/media/etcdir/hosts');
	expect(dir.status).not.toBe(200);
	// (d) a planted link inside the client release is refused
	const client = await get(port, '/dedalo/core/foreign.txt');
	expect(client.status).not.toBe(200);
	// (e) a type folder linked to another disk serves while link and target have ONE owner;
	// `etcdir` in (c) is the same shape with two, the link `sudo ln -s` makes (RDA-1753)
	expect(await get(port, '/dedalo/media/av/linked.jpg')).toEqual({
		status: 200,
		body: 'LINKED-MEDIA',
	});
	// the target really is readable: a refusal above is the policy, not a permission error
	expect(statSync(foreign).size).toBeGreaterThan(0);
}

const nginxMissing = NGINX === null || OPENSSL === null;
describe.skipIf(nginxMissing && !LINUX)('nginx serves no planted foreign symlink (RCX-085)', () => {
	test('nginx + openssl are present (required on Linux)', () => {
		expect(nginxMissing ? 'nginx/openssl missing on PATH' : 'present').toBe('present');
	});

	test.each(['published', 'code'] as const)(
		'the rendered site (client %s): own files 200, foreign links and the media siblings refused',
		async (source) => {
			const root = join(DIR, `nginx_${source}`);
			mkdirSync(root);
			const port = freePort();
			const site = renderNginxSite(siteInput(root, port, source))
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
					'events { worker_connections 64; }',
					'http {',
					'\taccess_log off;',
					...['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'].map(
						(t) => `\t${t}_temp_path ${tmp}/${t};`,
					),
					'\ttypes { image/jpeg jpg; text/html html; text/plain txt; }',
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
				await (source === 'code' ? codeLegs(port) : legs(port, foreignTarget()));
			} finally {
				server.kill('SIGQUIT');
				await server.exited;
			}
		},
		30_000,
	);
});

const apacheMissing = APXS === null || OPENSSL === null;
describe.skipIf(apacheMissing && !LINUX)(
	'Apache serves no planted foreign symlink (RCX-085)',
	() => {
		test('apxs (Apache) + openssl are present (required on Linux)', () => {
			expect(apacheMissing ? 'apxs/openssl missing on PATH' : 'present').toBe('present');
		});

		test.each(['published', 'code'] as const)(
			'the rendered site (client %s): own files 200, foreign links and the media siblings refused',
			async (source) => {
				const root = join(DIR, `apache_${source}`);
				mkdirSync(join(root, 'www'), { recursive: true });
				const port = freePort();
				const input = siteInput(root, port, source);
				// The instance's own backend reads the files (owner ruling E4): ITS render is what
				// follows or refuses a link — its `<Directory />` keeps FollowSymLinks on (the
				// distribution default — the hostile case), the trees' own blocks must refuse.
				const backend = localBackend(join(root, 'backend'), input.paths.instance, freePort());
				mkdirSync(backend.dir);
				const backendServer = startLocalApacheBackend(input, backend);
				writeFileSync(join(root, 'site.conf'), renderApacheSite(input, backend));
				// The harness's main conf: Listen on the site's https port, a PERMISSIVE
				// `<Directory />` (Apache's default Options keep FollowSymLinks on — the hostile case).
				const main = apacheMainConf(root, port, join(root, 'site.conf'), true, {
					modules: ['ssl', 'proxy', 'proxy_http', 'log_config'],
				});
				writeFileSync(join(root, 'httpd.conf'), main);
				const server = Bun.spawn(
					[apacheBinary(), '-d', root, '-f', join(root, 'httpd.conf'), '-DFOREGROUND'],
					{
						stdin: 'ignore',
						stdout: 'pipe',
						stderr: 'pipe',
					},
				);
				try {
					await waitBackend(backend, backendServer);
					await waitTls(port, server, join(root, 'httpd_error.log'));
					await (source === 'code' ? codeLegs(port) : legs(port, foreignTarget()));
				} finally {
					server.kill('SIGTERM');
					backendServer.kill('SIGTERM');
					await Promise.all([server.exited, backendServer.exited]);
				}
			},
			30_000,
		);
	},
);

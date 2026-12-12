/**
 * THE PANEL PROPOSES THE WORK SYSTEM'S OWN WEB SERVER (publication host, C7 S3 F3).
 *
 * Measured 2026-11-30 on a one-machine nginx host: New publication host › Propose left
 * Web server = Apache, on the very server where Dédalo's installer had written
 * /etc/nginx/conf.d/dedalo-museo.conf. src/core/publication_host/work_web_server.ts reads which
 * server the install put this instance behind; proposeDraft uses it on one machine.
 *
 * Held with THE INSTALLER'S OWN RENDERS as the host's files (renderNginxSite, renderApacheSite,
 * writableRootsManifest), never typed copies:
 *   1. the twins: WORK_SITE_FILES is exactly the installer's OS rows' site paths, and the stamp
 *      prefix the reader looks for is the first line the installer writes;
 *   2. the reading: the instance from the manifest, else from the running unit; exactly one
 *      server's stamped site → that server; none, both, another instance's file, a hand-made unit
 *      → null (never guessed);
 *   3. the proposal: one machine takes it, two machines and "not known" stay Apache;
 *   4. the panel action passes it for one machine only;
 *   5. the LAYOUT (C8 S3 F2): the same reading names the installer's instance; one machine whose
 *      work system the installer laid out in /opt and /srv is proposed `system`, every other
 *      case `home`; the panel action asks on one machine only.
 */

import { describe, expect, test } from 'bun:test';
import {
	createSetupActions,
	loadDefaultSetupDeps,
	type SetupDeps,
} from '../../src/core/area_maintenance/widgets/publication_host_setup.ts';
import { instancePaths } from '../../src/core/install/host/layout.ts';
import { OS_ROWS } from '../../src/core/install/host/os_support.ts';
import {
	dropinStamp,
	writableRootsManifest,
	writableRootsManifestPath,
} from '../../src/core/install/host/systemd/render.ts';
import { renderApacheSite } from '../../src/core/install/host/web/apache.ts';
import {
	BACKEND_PORT_FIRST,
	backendFiles,
} from '../../src/core/install/host/web/apache_backend.ts';
import { DEFAULT_BODY_CAPS } from '../../src/core/install/host/web/body_limits.ts';
import { productionMediaRules, renderNginxSite } from '../../src/core/install/host/web/nginx.ts';
import type { SiteInput } from '../../src/core/install/host/web/site.ts';
import type { InstallAnswers } from '../../src/core/install/install_plan.ts';
import { proposeDraft } from '../../src/core/publication_host/drafts.ts';
import {
	WORK_SITE_FILES,
	workInstallInstance,
	workWebServer,
} from '../../src/core/publication_host/work_web_server.ts';
import type { Principal } from '../../src/core/security/permissions.ts';

const INSTANCE = 'museo';

function siteInput(instance: string = INSTANCE): SiteInput {
	const answers = {
		instance,
		install_dir: `/home/ded_${instance}`,
		service_user: `ded_${instance}`,
		service_group: `ded_${instance}`,
		media_path: `/srv/dedalo/${instance}/dedalo/media`,
		unix_socket: `/run/dedalo-${instance}/dedalo_ts.sock`,
		backup_dir: `/var/backups/dedalo/${instance}`,
		backup_site_builder: false,
		server_name: 'dedalo.museum.test',
		http_port: '80',
		https_port: '443',
		media_access_mode: 'publication',
		tls_mode: 'files',
		tls_extra_names: '',
	} as InstallAnswers;
	return {
		paths: instancePaths(answers, '1.4.5', `ded_${instance}`),
		answers,
		stamp: dropinStamp(instance, `sha256:${'ab'.repeat(32)}`),
		cert: { fullchain: '/etc/ssl/dedalo/fullchain.pem', key: '/etc/ssl/dedalo/privkey.pem' },
		acme: false,
		logDir: '/var/log/nginx',
		mediaRules: productionMediaRules(instance),
		bodyCaps: DEFAULT_BODY_CAPS,
	};
}

const MANIFEST_PATH = writableRootsManifestPath(INSTANCE);
const MANIFEST = (() => {
	const input = siteInput();
	return writableRootsManifest(input.paths, input.answers, input.stamp);
})();
/** The installer's Apache site of `input` (its own backend on the first port — owner ruling E4). */
function apacheSite(input: SiteInput): string {
	const dir = `/etc/apache2/dedalo/${input.paths.instance}`;
	return renderApacheSite(input, {
		instance: input.paths.instance,
		port: BACKEND_PORT_FIRST,
		files: backendFiles(dir),
		dir,
		moduleDir: '/usr/lib/apache2/modules',
	});
}

const NGINX_SITE = '/etc/nginx/conf.d/dedalo-museo.conf';
const APACHE_DEBIAN = '/etc/apache2/sites-available/dedalo-museo.conf';
const APACHE_EL = '/etc/httpd/conf.d/dedalo-museo.conf';
const CGROUP = '/proc/self/cgroup';

/** A host of exactly these files; every other read answers "not there". */
function host(files: Record<string, string>): {
	readText: (path: string) => Promise<string | null>;
	asked: string[];
} {
	const asked: string[] = [];
	return {
		asked,
		readText: async (path) => {
			asked.push(path);
			return files[path] ?? null;
		},
	};
}

describe("the twins: the reader's paths and stamp are the installer's", () => {
	test("WORK_SITE_FILES holds exactly the site paths of the installer's OS rows, per web server", () => {
		for (const kind of ['nginx', 'apache'] as const) {
			const rows = [...new Set(OS_ROWS.map((row) => row.web[kind].sitePath))].sort();
			expect(rows.length).toBeGreaterThan(0);
			expect([...WORK_SITE_FILES[kind]].sort()).toEqual(rows);
		}
	});

	test("the site file's first line is the instance's stamp, in both servers' renders", () => {
		for (const text of [renderNginxSite(siteInput()), apacheSite(siteInput())]) {
			expect(text.split('\n')[0]).toMatch(/^# dedalo-install museo [0-9a-f]{16}$/);
		}
	});
});

describe('which web server this work system runs behind', () => {
	test('the instance from the manifest, its nginx site → nginx (the C7 S3 host); its Apache site, either layout → apache', async () => {
		const nginx = host({ [MANIFEST_PATH]: MANIFEST, [NGINX_SITE]: renderNginxSite(siteInput()) });
		expect(await workWebServer({ manifestPath: MANIFEST_PATH, readText: nginx.readText })).toBe(
			'nginx',
		);
		// The manifest named the instance: the running unit was never asked.
		expect(nginx.asked).not.toContain(CGROUP);
		for (const path of [APACHE_DEBIAN, APACHE_EL]) {
			const apache = host({ [MANIFEST_PATH]: MANIFEST, [path]: apacheSite(siteInput()) });
			expect(await workWebServer({ manifestPath: MANIFEST_PATH, readText: apache.readText })).toBe(
				'apache',
			);
		}
	});

	test('no manifest (an install older than it), or one that cannot be read: the instance is the unit this process runs as', async () => {
		const unit = '0::/system.slice/system-dedalo\\x2dts.slice/dedalo-ts@museo.service\n';
		const files = { [CGROUP]: unit, [NGINX_SITE]: renderNginxSite(siteInput()) };
		expect(await workWebServer({ manifestPath: undefined, readText: host(files).readText })).toBe(
			'nginx',
		);
		expect(await workWebServer({ manifestPath: '', readText: host(files).readText })).toBe('nginx');
		expect(
			await workWebServer({ manifestPath: MANIFEST_PATH, readText: host(files).readText }),
		).toBe('nginx');
		expect(
			await workWebServer({
				manifestPath: MANIFEST_PATH,
				readText: host({ ...files, [MANIFEST_PATH]: '{"format":1}' }).readText,
			}),
		).toBe('nginx');
	});

	test("MUTATION: never guessed — no instance, no site, both servers' sites, another instance's file, a hand-made unit", async () => {
		const nginxSite = renderNginxSite(siteInput());
		const apacheText = apacheSite(siteInput());
		const read = (
			files: Record<string, string>,
			manifestPath: string | undefined = MANIFEST_PATH,
		) => workWebServer({ manifestPath, readText: host(files).readText });
		// A developer checkout: no manifest, no unit — the site files of some instance prove nothing.
		expect(await read({ [NGINX_SITE]: nginxSite }, undefined)).toBeNull();
		// The instance is known, no site file of it.
		expect(await read({ [MANIFEST_PATH]: MANIFEST })).toBeNull();
		// Both servers hold a site of this instance (moved from one to the other): not this code's to pick.
		expect(
			await read({ [MANIFEST_PATH]: MANIFEST, [NGINX_SITE]: nginxSite, [APACHE_EL]: apacheText }),
		).toBeNull();
		// A file at the path that is not this instance's render (another instance's stamp; no stamp; the stamp below line 1).
		for (const text of [
			renderNginxSite(siteInput('otro')),
			'server { }\n',
			`# mine\n${nginxSite}`,
			nginxSite.replace('# dedalo-install museo ', '# dedalo-install museo2 '),
		]) {
			expect(await read({ [MANIFEST_PATH]: MANIFEST, [NGINX_SITE]: text })).toBeNull();
		}
		// …and with the Apache site beside such a file, Apache it is.
		expect(
			await read({
				[MANIFEST_PATH]: MANIFEST,
				[NGINX_SITE]: 'server { }\n',
				[APACHE_DEBIAN]: apacheText,
			}),
		).toBe('apache');
		// A unit the installer never makes names no instance.
		const hand = {
			[CGROUP]: '0::/system.slice/dedalo-ts@master7.dedalo.dev.service\n',
			'/etc/nginx/conf.d/dedalo-master7.dedalo.dev.conf': nginxSite.replace(
				'# dedalo-install museo ',
				'# dedalo-install master7.dedalo.dev ',
			),
		};
		expect(await read(hand, undefined)).toBeNull();
	});
});

describe('the proposal', () => {
	const context = { drafts: [], registry: { version: 1, hosts: [] } } as never;
	const propose = (machines: 'one' | 'two', webServer?: 'apache' | 'nginx' | null) =>
		proposeDraft(
			{
				domain: 'museum.org',
				machines,
				listenHost: machines === 'two' ? '10.8.0.2' : '',
				apis: 'v2_only',
				engineAccount: 'ded_museo',
				mediaRoot: '/srv/dedalo/museo/dedalo/media',
				...(webServer === undefined ? {} : { webServer }),
			},
			context,
		).draft.web.server;

	test("one machine: the work system's own web server; Apache only when the host does not tell", () => {
		expect(propose('one', 'nginx')).toBe('nginx');
		expect(propose('one', 'apache')).toBe('apache');
		expect(propose('one', null)).toBe('apache');
		expect(propose('one')).toBe('apache');
	});

	test("MUTATION: two machines never take this server's — the other machine's is not known here", () => {
		expect(propose('two', 'nginx')).toBe('apache');
	});
});

describe('the panel action', () => {
	const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };

	async function actions(
		webServer: 'apache' | 'nginx' | null,
	): Promise<{ run: ReturnType<typeof createSetupActions>; asked: number[] }> {
		const real = await loadDefaultSetupDeps();
		const asked: number[] = [];
		const deps: SetupDeps = {
			...real,
			loadRegistry: () => ({ version: 1, hosts: [] }) as never,
			loadDrafts: () => ({ version: 1, drafts: [] }) as never,
			engineAccount: () => 'ded_museo',
			engineMediaRoot: () => '/srv/dedalo/museo/dedalo/media',
			engineWebServer: async () => {
				asked.push(1);
				return webServer;
			},
			engineInstallInstance: async () => null,
			publicationDatabases: async () => ({ databases: [], invalid: [] }),
		};
		return { run: createSetupActions(async () => deps), asked };
	}
	const proposed = (answer: { data?: unknown }) =>
		(answer.data as { draft: { web: { server: string } } }).draft.web.server;

	test('propose_draft on one machine asks which web server this work system runs behind and proposes it', async () => {
		const nginx = await actions('nginx');
		expect(
			proposed(await nginx.run.propose_draft({ domain: 'museum.org', machines: 'one' }, ROOT)),
		).toBe('nginx');
		expect(nginx.asked).toHaveLength(1);
		const unknown = await actions(null);
		expect(proposed(await unknown.run.propose_draft({ domain: 'museum.org' }, ROOT))).toBe(
			'apache',
		);
	});

	test('MUTATION: on two machines it is not even asked', async () => {
		const two = await actions('nginx');
		expect(
			proposed(
				await two.run.propose_draft(
					{ domain: 'museum.org', machines: 'two', listen_host: '10.8.0.2' },
					ROOT,
				),
			),
		).toBe('apache');
		expect(two.asked).toHaveLength(0);
	});
});

describe('the layout the panel proposes (C8 S3 F2)', () => {
	const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
	const context = { drafts: [], registry: { version: 1, hosts: [] } } as never;
	const layoutOf = (machines: 'one' | 'two', systemInstall?: boolean) =>
		proposeDraft(
			{
				domain: 'museum.org',
				machines,
				listenHost: machines === 'two' ? '10.8.0.2' : '',
				apis: 'v2_only',
				engineAccount: 'ded_museo',
				mediaRoot: '/srv/dedalo/museo/dedalo/media',
				...(systemInstall === undefined ? {} : { systemInstall }),
			},
			context,
		).draft.layout;

	test("the installer's instance is read from the manifest, else from the unit; a checkout names none", async () => {
		expect(
			await workInstallInstance({
				manifestPath: MANIFEST_PATH,
				readText: host({ [MANIFEST_PATH]: MANIFEST }).readText,
			}),
		).toBe(INSTANCE);
		const unit = '0::/system.slice/system-dedalo\\x2dts.slice/dedalo-ts@museo.service\n';
		expect(
			await workInstallInstance({
				manifestPath: undefined,
				readText: host({ [CGROUP]: unit }).readText,
			}),
		).toBe(INSTANCE);
		expect(
			await workInstallInstance({ manifestPath: undefined, readText: host({}).readText }),
		).toBeNull();
	});

	test('one machine + a work system the installer laid out in the system directories → system; else home', () => {
		expect(layoutOf('one', true)).toBe('system');
		expect(layoutOf('one', false)).toBe('home');
		expect(layoutOf('one')).toBe('home');
	});

	test("MUTATION: two machines stay home — this server's layout says nothing of the other's", () => {
		expect(layoutOf('two', true)).toBe('home');
	});

	async function actions(instance: string | null) {
		const real = await loadDefaultSetupDeps();
		const asked: number[] = [];
		const deps: SetupDeps = {
			...real,
			loadRegistry: () => ({ version: 1, hosts: [] }) as never,
			loadDrafts: () => ({ version: 1, drafts: [] }) as never,
			engineAccount: () => 'ded_museo',
			engineMediaRoot: () => '/srv/dedalo/museo/dedalo/media',
			engineWebServer: async () => null,
			engineInstallInstance: async () => {
				asked.push(1);
				return instance;
			},
			publicationDatabases: async () => ({ databases: [], invalid: [] }),
		};
		return { run: createSetupActions(async () => deps), asked };
	}
	const layout = (answer: { data?: unknown }) =>
		(answer.data as { draft: { layout: string; site: { home?: string } } }).draft.layout;

	test('propose_draft: one machine asks and follows; two machines never ask', async () => {
		const system = await actions('museo');
		expect(layout(await system.run.propose_draft({ domain: 'museum.org' }, ROOT))).toBe('system');
		expect(system.asked).toHaveLength(1);
		const checkout = await actions(null);
		expect(layout(await checkout.run.propose_draft({ domain: 'museum.org' }, ROOT))).toBe('home');
		const two = await actions('museo');
		expect(
			layout(
				await two.run.propose_draft(
					{ domain: 'museum.org', machines: 'two', listen_host: '10.8.0.2' },
					ROOT,
				),
			),
		).toBe('home');
		expect(two.asked).toHaveLength(0);
	});
});

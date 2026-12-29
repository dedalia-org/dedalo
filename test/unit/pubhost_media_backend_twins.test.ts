/**
 * ONE-MACHINE PUBLICATION HOST, SHARED MEDIA, SERVED BY THE WORK INSTANCE'S OWN BACKEND (owner
 * pick (a), 2026-12-13) — the spellings the two packages must agree on, held equal here (the
 * publication agent is a package of its own and imports nothing of the engine).
 *
 * The work installer (src/core/install/host/web/apache_backend.ts, os_support.ts, registry.ts)
 * owns the backend: its unit, account, configuration, rules directory, the publication vhost's
 * reserved Host and the include file it loads. The agent's provisioner
 * (publication/host_agent/src/provision/{layout,render/web_include,init/observe}.ts) observes the
 * installer's registry, declares `media.backend`, proxies to that Host and writes that file. A
 * respelling on one side only would leave the publication site's media 404 (no vhost answers, no
 * include loaded) with every gate of each package green.
 */
import { describe, expect, test } from 'bun:test';
import { basename, dirname } from 'node:path';
import {
	observeWorkBackends,
	WORK_BACKEND_ROWS,
	WORK_INSTALLER_REGISTRY,
} from '../../publication/host_agent/src/provision/init/observe.ts';
import {
	osFamily,
	parseOsRelease,
} from '../../publication/host_agent/src/provision/init/parse/os.ts';
import {
	BACKEND_CONFIG_NAME,
	BACKEND_HTTPD_CANDIDATES,
	BACKEND_RULES_DIR_NAME,
	BACKEND_UNIT_PATTERN,
} from '../../publication/host_agent/src/provision/layout.ts';
import {
	MEDIA_BACKEND_HOST,
	MEDIA_RULES_FILE_PREFIX,
} from '../../publication/host_agent/src/provision/render/web_include.ts';
import { INSTALL_STATE_ROOT } from '../../src/core/install/host/layout.ts';
import { OS_ROWS } from '../../src/core/install/host/os_support.ts';
import type { InstanceEntry } from '../../src/core/install/host/registry.ts';
import {
	backendFiles,
	backendUnit,
	backendUser,
	PUBLICATION_MEDIA_HOST,
	PUBLICATION_RULES_FILE,
} from '../../src/core/install/host/web/apache_backend.ts';
import { HOST_VARIANTS, productionPlanCtx, REPO_ROOT } from '../helpers/install_host_scratch.ts';

const MEDIA = '/home/ded_twinx/media';

/** The paths of a planned install (the media's address is the installer's own). */
const PLAN_PATHS = productionPlanCtx(
	HOST_VARIANTS[0] as (typeof HOST_VARIANTS)[number],
	REPO_ROOT,
).paths;

/** A registry entry as the work installer writes it (registry.ts InstanceEntry). */
function registryEntry(instance: string, port: number): InstanceEntry {
	return {
		instance,
		bun_pin: null,
		templates: true,
		selinux_module: false,
		nginx_map_owner: false,
		catch_all: false,
		web_backend_port: port,
		media: MEDIA,
		user: `ded_${instance}`,
		group: `ded_${instance}`,
		install_dir: `/opt/dedalo/instances/${instance}`,
		backup_dir: `/srv/dedalo/${instance}/backups`,
	};
}

/** The agent's observe ports over a registry holding exactly one entry. */
function registryPorts(entry: InstanceEntry) {
	const name = `${entry.instance}.json`;
	return {
		io: {
			readRootFile: (path: string) =>
				path === `${WORK_INSTALLER_REGISTRY}/${name}` ? JSON.stringify(entry) : null,
			readProcFile: () => null,
			readOperatorFile: () => {
				throw new Error('unused');
			},
			readFoundFile: () => {
				throw new Error('unused');
			},
		},
		fs: {
			readDir: (path: string) => (path === WORK_INSTALLER_REGISTRY ? [name] : null),
		} as never,
	};
}

describe('the publication agent and the work installer spell the media backend alike', () => {
	test('the reserved Host and the include file', () => {
		expect(MEDIA_BACKEND_HOST).toBe(PUBLICATION_MEDIA_HOST);
		expect(`${MEDIA_RULES_FILE_PREFIX}.apache.conf`).toBe(PUBLICATION_RULES_FILE);
	});

	test('the configuration and the agent directory beside it', () => {
		const files = backendFiles('/etc/apache2/dedalo/twinx');
		expect(basename(files.conf)).toBe(BACKEND_CONFIG_NAME);
		expect(files.publicationDir).toBe(`${dirname(files.conf)}/${BACKEND_RULES_DIR_NAME}`);
		expect(files.publicationRules).toBe(`${files.publicationDir}/${PUBLICATION_RULES_FILE}`);
	});

	test("every OS row, by its own os-release ids through the agent's family dispatch: the configuration and httpd the agent observes are the row's", () => {
		const apacheRows = OS_ROWS.filter((row) => row.web.apache.backend !== undefined);
		expect(apacheRows.length).toBeGreaterThanOrEqual(3);
		let judged = 0;
		for (const row of apacheRows) {
			for (const id of row.ids) {
				const family = osFamily(parseOsRelease(`ID=${id}\nVERSION_ID=${row.versionMajor}\n`));
				const [found] = observeWorkBackends(registryPorts(registryEntry('twinx', 650)), family);
				expect({
					row: row.id,
					id,
					config: found?.backend.config,
					httpd: found?.backend.httpd,
				}).toEqual({
					row: row.id,
					id,
					config: backendFiles(row.web.apache.rulesDir.replace('<i>', 'twinx')).conf,
					httpd: row.web.apache.backend?.httpd,
				});
				expect(BACKEND_HTTPD_CANDIDATES).toContain(found?.backend.httpd as string);
				judged++;
			}
		}
		expect(judged).toBeGreaterThanOrEqual(apacheRows.length);
	});

	test('the registry an installer writes is read back as the backend it runs', () => {
		expect(WORK_INSTALLER_REGISTRY).toBe(`${INSTALL_STATE_ROOT}/instances`);
		for (const family of ['debian', 'el'] as const) {
			const [found] = observeWorkBackends(registryPorts(registryEntry('twinx', 650)), family);
			const rulesDir = `${WORK_BACKEND_ROWS[family].rulesDir}/twinx`;
			expect(found).toEqual({
				instance: 'twinx',
				media: MEDIA,
				backend: {
					unit: backendUnit('twinx').replace(/\.service$/, ''),
					user: backendUser('twinx'),
					group: 'ded_twinx',
					port: 650,
					config: backendFiles(rulesDir).conf,
					httpd: WORK_BACKEND_ROWS[family].httpd,
					path: `/dedalo/${PLAN_PATHS.mediaDir}`,
				},
			});
			expect(BACKEND_UNIT_PATTERN.test(found?.backend.unit ?? '')).toBe(true);
		}
		// an entry with no backend (nginx instance) or an unparsable one serves nothing here
		const nginx = { ...registryEntry('zzn', 650), web_backend_port: null };
		expect(observeWorkBackends(registryPorts(nginx), 'debian')).toEqual([]);
	});
});

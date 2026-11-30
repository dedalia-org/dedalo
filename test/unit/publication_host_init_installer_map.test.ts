/**
 * THE WORK SYSTEM'S OWN NGINX MAP IS NOT A HAND MAP (publication-host provision init, C7 S3 F2).
 *
 * Measured 2026-11-30, one machine, nginx for the work system (Production installer) and the
 * publication site: init called the installer's own media map "hand-placed", offered to move it
 * and removed the file — which the installer's include names BY NAME, so `nginx -t` failed, init
 * rolled back, and the vhost and the pairing were never reached. Its reason ("nginx lets each of
 * these variables be defined only once") was false: nginx accepts two maps of one variable and
 * uses the later one.
 *
 * Held here with THE INSTALLER'S REAL RENDERS (mapInclude, buildNginxMap), never a typed copy:
 *   1. the twin: init's marker (INSTALLER_MAP_MARKER) is the first line the installer writes, and
 *      the installer's include names its map copy without a wildcard;
 *   2. init's reading of that host (`nginx -T` → parse → installerMapFacts): the map is the work
 *      system's (never a foreign one), and beside the host map root renders from the same engine's
 *      push it is THE SAME map — one machine paired with itself changes nothing by loading both;
 *   3. under a real nginx (when installed; required on Linux): both maps loaded pass the
 *      configtest; the copy REMOVED fails it (the rollback init caused); the copy kept but emptied
 *      of its blocks passes (what init does to a hand map an include names plainly).
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	INSTALLER_MAP_MARKER,
	installerMapFacts,
	OUR_MAP_VARIABLES,
} from '../../publication/host_agent/src/provision/init/observe.ts';
import {
	expandIncludes,
	findMapDefinitions,
	includeSites,
	splitNginxT,
} from '../../publication/host_agent/src/provision/init/parse/nginx.ts';
import { handMapLines } from '../../publication/host_agent/src/provision/init/web_txn.ts';
import {
	contributionOf,
	isMapRefusal,
	parseNginxMap,
} from '../../publication/host_agent/src/rules/directives.ts';
import { HOST_MAP_FILE, renderHostMap } from '../../publication/host_agent/src/rules/host_map.ts';
import { sh } from '../../scripts/lib/web_server_harness.ts';
import {
	mapInclude,
	NGINX_MAP_INCLUDE,
	nginxRuleCopies,
} from '../../src/core/install/host/web/nginx.ts';
import { buildNginxConf, buildNginxMap } from '../../src/core/media/protection.ts';

const INSTANCE = 'museo';
const COPY = nginxRuleCopies(INSTANCE).map;
const HOST_LIVE = `/var/lib/dedalo_publication_host/_host/nginx_map/${HOST_MAP_FILE}`;
const PROVISIONED = '/etc/nginx/conf.d/dedalo_media_map.conf';

/** Root's host map from one instance's push of this engine's map. */
function hostMapText(text: string = buildNginxMap()): string {
	const parsed = parseNginxMap(text);
	if (isMapRefusal(parsed)) throw new Error(parsed.why);
	const contribution = contributionOf(parsed, 'site_museum_test');
	if (typeof contribution === 'string') throw new Error(contribution);
	return renderHostMap([contribution]).text;
}

/** `nginx -T` of a one-machine host: the installer's include and copy, init's include, the host map when pushed. */
function dump(options: { include?: string; hostMap?: string | null } = {}): string {
	const section = (file: string, text: string) => `# configuration file ${file}:\n${text}\n`;
	return [
		'nginx: the configuration file /etc/nginx/nginx.conf syntax is ok',
		'nginx: configuration file /etc/nginx/nginx.conf test is successful',
		section('/etc/nginx/nginx.conf', 'events {}\nhttp {\n\tinclude /etc/nginx/conf.d/*.conf;\n}'),
		section(NGINX_MAP_INCLUDE, options.include ?? mapInclude(INSTANCE)),
		section(COPY, buildNginxMap()),
		section(PROVISIONED, `include ${HOST_LIVE.slice(0, -1)}[${HOST_LIVE.slice(-1)}];`),
		...(options.hostMap === undefined || options.hostMap === null
			? []
			: [section(HOST_LIVE, options.hostMap)]),
	].join('\n');
}

function read(text: string) {
	const files = splitNginxT(text);
	const tree = expandIncludes(files);
	const maps = findMapDefinitions(tree, OUR_MAP_VARIABLES).filter((map) => map.file !== HOST_LIVE);
	return { maps, installer: installerMapFacts(files, includeSites(tree), maps, HOST_LIVE) };
}

describe("the installer's own renders", () => {
	test("the twin: the installer's include starts with init's marker and names its map copy by name", () => {
		const text = mapInclude(INSTANCE);
		expect(text.startsWith(`${INSTALLER_MAP_MARKER} `)).toBe(true);
		expect(text.split('\n').filter((line) => !line.startsWith('#') && line !== '')).toEqual([
			`include ${COPY};`,
		]);
		expect(/[*?[]/.test(COPY)).toBe(false);
	});

	test("init reads the work system's map as the work system's, on the installer's real files", () => {
		const before = read(dump());
		expect(before.maps.map((map) => map.file)).toEqual([COPY, COPY, COPY]);
		expect(before.installer).toEqual([{ file: COPY, include: NGINX_MAP_INCLUDE, hostMap: 'none' }]);
	});

	test("one machine paired with itself: the host map root renders from the push IS the installer's map", () => {
		expect(hostMapText()).toBe(buildNginxMap());
		expect(read(dump({ hostMap: hostMapText() })).installer).toEqual([
			{ file: COPY, include: NGINX_MAP_INCLUDE, hostMap: 'same' },
		]);
	});

	test("MUTATION: another engine's push (another hash) is said to differ, naming the later file; an unmarked include is not the installer's", () => {
		const other = buildNginxMap().replace(
			/^# config-hash: [0-9a-f]{64}$/m,
			`# config-hash: ${'c'.repeat(64)}`,
		);
		expect(read(dump({ hostMap: other })).installer).toEqual([
			{ file: COPY, include: NGINX_MAP_INCLUDE, hostMap: 'differs', inEffect: HOST_LIVE },
		]);
		const unmarked = mapInclude(INSTANCE).replace(INSTALLER_MAP_MARKER, '# a map of mine');
		const plain = read(dump({ include: unmarked }));
		// The same three maps were read: it is the marker that decides, not an empty reading.
		expect(plain.maps.length).toBeGreaterThan(2);
		expect(plain.installer).toEqual([]);
	});
});

/* ── under a real nginx ───────────────────────────────────────────────────────────── */

const NGINX =
	Bun.which('nginx') ??
	(Bun.which('nginx', { PATH: '/usr/sbin:/usr/local/sbin:/opt/homebrew/bin' }) as string | null);
const missing = NGINX === null;
const DIR = mkdtempSync(join(tmpdir(), 'zz-init-installer-map-'));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

describe('what nginx itself says of the two maps', () => {
	const confD = join(DIR, 'conf.d');
	const copy = join(DIR, 'dedalo', INSTANCE, 'media_protection_map.conf');
	const live = join(DIR, 'nginx_map', HOST_MAP_FILE);
	const rules = join(DIR, 'media_protection.conf');

	/** The host's files in the scratch prefix: the installer's include (its real text, the path moved), init's include, the gate. */
	function host(): string {
		for (const dir of [
			confD,
			join(DIR, 'dedalo', INSTANCE),
			join(DIR, 'nginx_map'),
			join(DIR, 'tmp'),
		])
			mkdirSync(dir, { recursive: true });
		const include = mapInclude(INSTANCE);
		expect(include).toContain(`include ${COPY};`);
		writeFileSync(join(confD, 'dedalo-00-media-map.conf'), include.replace(COPY, copy));
		writeFileSync(
			join(confD, 'dedalo_media_map.conf'),
			`include ${live.slice(0, -1)}[${live.slice(-1)}];\n`,
		);
		writeFileSync(rules, buildNginxConf('publication', ['image/thumb']));
		const main = join(DIR, 'nginx.conf');
		writeFileSync(
			main,
			[
				`pid ${DIR}/nginx.pid;`,
				`error_log ${DIR}/error.log warn;`,
				'events { worker_connections 16; }',
				'http {',
				'\taccess_log off;',
				...['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'].map(
					(kind) => `\t${kind}_temp_path ${DIR}/tmp/${kind};`,
				),
				`\tinclude ${confD}/*.conf;`,
				`\tserver { listen 127.0.0.1:18980; server_name work.test; include ${rules}; }`,
				'}',
				'',
			].join('\n'),
		);
		return main;
	}
	const configtest = (main: string) => sh([NGINX as string, '-t', '-p', DIR, '-c', main]);

	test('nginx is present (RED on Linux when missing)', () => {
		if (missing && process.platform === 'linux')
			throw new Error('nginx is not installed: the installer-map gate cannot run');
		if (missing)
			console.warn('[init_installer_map] nginx not installed here: the nginx cases are skipped');
	});

	test.skipIf(missing)(
		"the installer's map alone, then with the host map loaded too: nginx accepts both",
		() => {
			const main = host();
			writeFileSync(copy, buildNginxMap());
			rmSync(live, { force: true });
			expect(configtest(main).code).toBe(0);
			writeFileSync(live, hostMapText());
			const both = configtest(main);
			expect(both.out).toContain('test is successful');
			expect(both.code).toBe(0);
		},
	);

	test.skipIf(missing)(
		'the copy removed (what "move it" did): nginx refuses — the installer names it by name',
		() => {
			const main = host();
			writeFileSync(live, hostMapText());
			rmSync(copy, { force: true });
			const result = configtest(main);
			expect(result.code).not.toBe(0);
			expect(result.out).toMatch(/open\(\) ".*media_protection_map\.conf" failed/);
		},
	);

	test.skipIf(missing)(
		'a file an include names plainly, emptied of its map blocks and kept: nginx accepts',
		() => {
			const main = host();
			writeFileSync(live, hostMapText());
			const text = buildNginxMap();
			const found = handMapLines(text);
			if ('why' in found) throw new Error(found.why);
			const drop = new Set(found.lines);
			const kept = text
				.split('\n')
				.filter((_, index) => !drop.has(index))
				.join('\n');
			expect(kept).not.toContain('map $');
			writeFileSync(copy, kept);
			const result = configtest(main);
			expect(result.out).toContain('test is successful');
			expect(result.code).toBe(0);
		},
	);
});

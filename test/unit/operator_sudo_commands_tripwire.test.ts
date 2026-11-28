/**
 * OPERATOR `sudo` COMMANDS NEVER RUN THE INSTANCE'S OWN FILES AS ROOT (RCD-04,
 * owner ruling 2026-11-28 option 1).
 *
 * The instance dir (`<install_dir>`, the tree inside it) is the SERVICE USER's
 * to write. Every `sudo …` the engine or the installer tells an operator to run
 * as root must resolve OUTSIDE it — or a code execution as `ded_<i>` (an engine
 * RCE, a compromised tool) edits the named file and waits for the operator to
 * run it (the old `sudo <bun> run <tree>/scripts/ops/host_units_refresh.ts`).
 * The units re-render is the installer's verb, run from a sha-verified,
 * root-owned staged release (src/config/units_refresh_command.ts).
 *
 * MEASURED, NOT SPELLED: the commands are COLLECTED from the real emitters —
 *   (a) a whole production install on a scratch host (transcript, told,
 *       show-once lines, every file it wrote: the writable-roots manifest);
 *   (b) the root units refresh with a stale sibling (its `next`, the blockers'
 *       command and remedy — the sibling law);
 *   (c) the update run's host_units post-verify for every state that names the
 *       re-render, over a REAL tree inside a scratch install folder, the manifest
 *       carrying an OLD in-tree `refresh` (what hosts rendered before RCD-04 hold);
 *   (d) the engine's boot refusal for every manifest failure that names it, and
 *       the verb's own refusal;
 *   (e) the operator docs (docs/, engineering/PRODUCTION.md).
 * Each `sudo` command is cut out of the text, and every token that is an
 * absolute path must lie outside every instance dir of the scene; a command run
 * as another user (`sudo -u <user>`) is not root's. Every emitter that offers a
 * re-render names THE VERB, and an offered command IS the verb.
 * (f) Completeness: the files whose text holds a `sudo ` are exactly the
 * enrolled emitters above plus named exemptions (each with why it cannot name
 * an instance file) — a new emitter fails here until enrolled.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, relative } from 'node:path';
import { unitsRefreshCommand } from '../../src/config/units_refresh_command.ts';
import {
	type ConfiguredWritablePath,
	pathUnderRoot,
	writableRootsRefusal,
} from '../../src/config/writable_roots.ts';
import { hostFs } from '../../src/core/install/host/fs.ts';
import { recordedPlanContext } from '../../src/core/install/host/production/instance_record.ts';
import {
	refreshUnitsVerb,
	VERIFIED_STAGE_ROOT,
} from '../../src/core/install/host/production/refresh_units_verb.ts';
import { refreshInstanceUnits } from '../../src/core/install/host/production/units_refresh.ts';
import type { HostUnitsState } from '../../src/core/update/run/host_units.ts';
import { readHostUnitsState } from '../../src/core/update/run/host_units.ts';
import type { RunJournal } from '../../src/core/update/run/journal.ts';
import { RUN_VERIFY_PREDICATES, type VerifyReads } from '../../src/core/update/run/verify.ts';
import {
	BUN_PIN,
	freshRequest,
	INSTANCE,
	productionPlan,
	REPO_ROOT,
	runHost,
	SCRATCH_DIR,
	scratchFilePaths,
} from '../helpers/install_host_scratch.ts';
import {
	plantEarlierShipped,
	plantStaleSibling,
	readRecordOver,
	SCENE_VARIANT,
	sceneHost,
} from '../helpers/refresh_units_scene.ts';

const VARIANT = SCENE_VARIANT;
const SIBLING = 'zzother';
const base = mkdtempSync(join(tmpdir(), 'dedalo_operator_sudo_'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** THE VERB, as an offered command must be exactly (any instance name, or the `<i>` placeholder). */
const VERB =
	/^sudo sh install\.sh --release "\$URL" --release-sha256 "\$SHA" -- --route production --instance (?:[a-z][a-z0-9_]*|<i>) --refresh-units$/;

// ── cutting the commands out of the text ─────────────────────────────────────

/** Every `sudo …` command in `text`, as its tokens (to the end of the clause it sits in). */
function sudoCommands(text: string): string[][] {
	const commands: string[][] = [];
	for (const match of text.matchAll(/(?:^|[\s`'"(])sudo\s/g)) {
		const start = (match.index ?? 0) + match[0].indexOf('sudo');
		const line = text.slice(start).split('\n')[0] as string;
		const tokens: string[] = [];
		for (const raw of line.split(/\s+/)) {
			if (raw === '—' || raw === '…' || raw === 'then' || raw.startsWith('(')) break;
			const token = raw.replace(/[`),.;:]+$/, '');
			if (token !== '') tokens.push(token);
			if (token !== raw) break;
		}
		commands.push(tokens);
	}
	return commands;
}

/** The absolute paths a command's tokens name (`--flag=/path` included), quotes stripped. */
function pathTokens(tokens: readonly string[]): string[] {
	return tokens
		.map((token) => token.replace(/^[^=]*=/, '').replace(/^["']|["']$/g, ''))
		.filter((token) => token.startsWith('/'))
		.map((token) => normalize(token));
}

/**
 * Does it act as root on what it names? `sudo -u <user>` / `--user=<user>` and
 * `sudo runuser -u <user> --` run as that user (root only when named root); an
 * INSPECTION program (`ls`, `stat`) names a path without opening its content or
 * running it — a link there shows as a link, never followed into root's reach.
 */
function runsAsRoot(tokens: readonly string[]): boolean {
	const asUser = (at: number) =>
		tokens[at] === '-u' ? tokens[at + 1] : /^--user=(.+)$/.exec(tokens[at] ?? '')?.[1];
	const user = tokens[1] === 'runuser' ? asUser(2) : asUser(1);
	if (user !== undefined) return user === 'root' || user === '0';
	return !INSPECTION_ONLY.has(tokens[1] ?? '');
}

/** Programs that report on a path without reading its content or executing it. */
const INSPECTION_ONLY: ReadonlySet<string> = new Set(['ls', 'stat']);

interface Emitted {
	emitter: string;
	text: string;
}

/** The root-run commands of the emitted texts that name a path inside one of `instanceDirs`. */
function offending(
	emitted: readonly Emitted[],
	instanceDirs: readonly string[],
): { emitter: string; command: string; path: string }[] {
	const found: { emitter: string; command: string; path: string }[] = [];
	for (const { emitter, text } of emitted) {
		for (const tokens of sudoCommands(text)) {
			if (!runsAsRoot(tokens)) continue;
			for (const path of pathTokens(tokens)) {
				if (instanceDirs.some((dir) => pathUnderRoot(path, dir))) {
					found.push({ emitter, command: tokens.join(' '), path });
				}
			}
		}
	}
	return found;
}

// ── (c) the update run's host_units over a real tree in a scratch install folder

const INSTALL_FOLDER = join(base, 'home', 'ded_zzupd');
const TREE = join(INSTALL_FOLDER, 'dedalo');
const OLD_REFRESH = `sudo /opt/dedalo/bun/${BUN_PIN}/bun run ${TREE}/scripts/ops/host_units_refresh.ts --instance zzupd`;

function plantTree(): string[] {
	mkdirSync(join(TREE, 'deploy/systemd'), { recursive: true });
	const names = readdirSync(join(REPO_ROOT, 'deploy/systemd')).filter(
		(name) => name.endsWith('.service') || name.endsWith('.timer'),
	);
	for (const name of names) {
		writeFileSync(
			join(TREE, 'deploy/systemd', name),
			readFileSync(join(REPO_ROOT, 'deploy/systemd', name), 'utf8'),
		);
	}
	return names;
}

function manifest(over: Record<string, unknown> = {}): string {
	return JSON.stringify({
		format: 1,
		instance: 'zzupd',
		stamp: 'abcdef0123456789',
		read_write_paths: [INSTALL_FOLDER, '/srv/dedalo/zzupd', '/run/dedalo-zzupd', '/tmp'],
		refresh: OLD_REFRESH,
		planned: {
			MEDIA_PATH: '/srv/dedalo/zzupd/dedalo/media',
			DEDALO_BACKUP_DIR: `${INSTALL_FOLDER}/backups`,
			SERVER_UNIX_SOCKET: '/run/dedalo-zzupd/dedalo_ts.sock',
		},
		...over,
	});
}

/** The host_units verdict (detail + offer) of one real host read. */
async function hostUnitsEmitted(
	state: HostUnitsState,
): Promise<{ detail: string; offer?: string }> {
	const predicate = RUN_VERIFY_PREDICATES.find((p) => p.id === 'host_units');
	if (predicate === undefined) throw new Error('no host_units predicate');
	const verdict = await predicate.check(
		{} as RunJournal,
		{
			hostUnits: async () => state,
		} as unknown as VerifyReads,
	);
	return verdict as { detail: string; offer?: string };
}

// ── (f) the census ───────────────────────────────────────────────────────────

/** The files whose text names a sudo command, enrolled above (each leg collects them). */
const ENROLLED: readonly string[] = [
	'src/config/units_refresh_command.ts',
	'src/core/install/host/production/engine_delegate.ts',
	'src/core/install/host/production/refresh_units_verb.ts',
	'src/core/install/host/production/units_refresh.ts',
];

/** Files that name `sudo` for something else — none can name an instance file. */
const EXEMPT: Readonly<Record<string, string>> = {
	'src/core/publication_host/pair_flow.ts':
		'the publication machine (another host): `sudo cat <credential>` of its own agent',
	'src/core/publication_host/agent_client.ts':
		'`sudo -u <engine user>` — runs as the engine user, never root',
	'src/core/area_maintenance/widgets/publication_hosts.ts':
		'`sudo -u <engine user>` — runs as the engine user, never root',
	'client/dedalo/core/area_maintenance/widgets/publication_hosts/js/render_publication_hosts.js':
		'`sudo -u <engine user>` — runs as the engine user, never root',
	'client/dedalo/core/area_maintenance/widgets/update_code/js/render_update_status.js':
		"the docker route: `./deploy/dedalo-image-updater.sh` in the OPERATOR's checkout (no service user owns it)",
	'src/core/install/dev_trust.ts': 'developer route: the system CA tools (no instance dir exists)',
	'src/core/install/dev_certificate.ts':
		'developer route: the system CA tools (no instance dir exists)',
	'src/core/install/dev_serve.ts': 'developer route: `sudo … --resume` of the installer',
	'src/core/install/probes.ts': '`sudo sh install.sh` — the installer the operator started',
	'src/core/install/screen_text.ts': '`sudo sh install.sh` — the installer the operator started',
	'src/core/install/screen_model.ts': '`sudo sh install.sh` — the installer the operator started',
	'src/core/install/install_probe_client.ts': 'a comment on a sudo-run installer (no command)',
	'src/core/install/host/host_executor.ts':
		'`sudo sh install.sh` — the installer the operator started',
	'src/core/install/host/production/preflight.ts':
		'`sudo sh install.sh …` — the installer the operator started',
	'src/core/install/host/production/tls.ts':
		'the system CA tools (update-ca-certificates / update-ca-trust)',
	'src/core/install/host/tls_trust.ts':
		'the system CA tools (update-ca-certificates / update-ca-trust)',
	'src/core/install/host/stack/preflight.ts': 'docker route: systemctl / usermod of docker',
	'src/core/install/host/stack/up.ts': 'docker route: `sudo ss -tlnp`',
	'src/core/install/host/stack/health.ts': 'docker route: the system CA tools',
	'src/core/install/install_plan.ts':
		"`sudo sh install.sh --release <archive> …` — the verb's own usage sentence (the bootstrap form)",
	'src/config/install_state.ts': '`sudo sh install.sh … --resume` — the installer',
	'src/core/install/host/production/refresh_units_cli.ts':
		'`sudo sh install.sh …` — the root refusal of the verb the operator started',
	'scripts/ci/instance_tier.sh': 'a comment on the drill runner (no sudo reaches a host)',
	'scripts/install_main.ts': '`sudo sh install.sh` — the installer the operator started',
	'scripts/publication_host_init_drill.ts': 'a drill on a scratch publication machine',
	'scripts/publication_host_pair.ts': 'the publication machine pairing (`sudo -u`)',
	'scripts/site_builder_pair.ts': 'the site-builder pairing (`sudo -u`)',
	'scripts/publication_host_agent_drill.ts': 'a drill on a scratch publication machine',
	'scripts/publication_host_engine_drill.ts': 'a drill on a scratch publication machine',
	'scripts/lib/publication_host_agent_scene.ts': 'a drill on a scratch publication machine',
	'scripts/lib/publication_host_agent_drill_kit.ts': 'a drill on a scratch publication machine',
};

const CENSUS_ROOTS = ['src', 'scripts', 'tools', 'client/dedalo/core'];

function censusFiles(): string[] {
	const found: string[] = [];
	for (const root of CENSUS_ROOTS) {
		for (const entry of readdirSync(join(REPO_ROOT, root), {
			recursive: true,
			withFileTypes: true,
		})) {
			if (!entry.isFile() || !/\.(ts|js|sh)$/.test(entry.name)) continue;
			const path = join(entry.parentPath, entry.name);
			if (path.includes('/node_modules/')) continue;
			if (/(?:^|[\s`'"(])sudo\s/.test(readFileSync(path, 'utf8'))) {
				found.push(relative(REPO_ROOT, path));
			}
		}
	}
	return found.sort();
}

// ── the gate ─────────────────────────────────────────────────────────────────

describe('RCD-04: no operator sudo command runs a file of the instance dir as root', () => {
	test('the cutter: a clause, a quoted command, `sudo -u`, an absolute path inside the dir', () => {
		expect(
			sudoCommands('re-render: sudo /x/bun run /home/ded_a/dedalo/s.ts --instance a (then)'),
		).toEqual([['sudo', '/x/bun', 'run', '/home/ded_a/dedalo/s.ts', '--instance', 'a']]);
		expect(sudoCommands(unitsRefreshCommand('a'))[0]?.join(' ')).toMatch(VERB);
		expect(runsAsRoot(['sudo', '-u', 'ded_a', 'grep'])).toBe(false);
		expect(runsAsRoot(['sudo', 'grep'])).toBe(true);
		expect(runsAsRoot(['sudo', 'runuser', '-u', 'ded_a', '--', 'sh'])).toBe(false);
		expect(runsAsRoot(['sudo', 'runuser', '-u', 'root', '--', 'sh'])).toBe(true);
		expect(runsAsRoot(['sudo', 'ls', '-Zd', '/home/ded_a/dedalo'])).toBe(false);
		expect(
			offending([{ emitter: 'x', text: 'sudo grep k /home/ded_a/private/.env' }], ['/home/ded_a']),
		).toHaveLength(1);
		expect(
			offending([{ emitter: 'x', text: 'sudo grep k /home/ded_a2/private/.env' }], ['/home/ded_a']),
		).toHaveLength(0);
	});

	test('(a)+(b) the installer: a production install and the root units refresh', async () => {
		const host = sceneHost(base);
		const { outcome, transcript } = await runHost(
			host,
			freshRequest(productionPlan(VARIANT).planFile),
		);
		expect(outcome.result).toBe('complete');
		const emitted: Emitted[] = [
			...[...transcript.lines, ...transcript.told].map((text) => ({
				emitter: 'install run',
				text,
			})),
			...transcript.shown.map((text) => ({ emitter: 'install show-once', text })),
		];
		const written = scratchFilePaths(host.root).filter(
			(path) => !path.includes(`/${SCRATCH_DIR}/`) && statSync(path).size < 1_000_000,
		);
		for (const path of written) {
			emitted.push({ emitter: relative(host.root, path), text: readFileSync(path, 'utf8') });
		}
		// the manifest names the verb (the boot refusal and the update read it from there)
		const manifestFile = written.find((path) => path.endsWith('dedalo-writable-roots.json'));
		expect(manifestFile).toBeDefined();
		const refresh = (
			JSON.parse(readFileSync(manifestFile as string, 'utf8')) as { refresh: string }
		).refresh;
		expect(refresh).toMatch(VERB);

		// (b) a stale sibling + an earlier shipped template: the refresh keeps it and names remedies
		plantStaleSibling(host, SIBLING);
		plantEarlierShipped(host);
		const deps = {
			fs: hostFs(host.root, join(host.root, SCRATCH_DIR, 'owners.json')),
			readRecord: readRecordOver(host),
			systemctl: () => undefined,
			source: host.source,
		};
		const report = refreshInstanceUnits(INSTANCE, deps);
		expect(report.blockers.map((b) => b.instance)).toEqual([SIBLING]);
		emitted.push({ emitter: 'refresh next', text: report.next });
		for (const blocker of report.blockers) {
			expect(blocker.refresh).toMatch(VERB);
			emitted.push({ emitter: 'sibling refresh', text: blocker.refresh ?? '' });
			emitted.push({ emitter: 'sibling remedy', text: blocker.remedy ?? '' });
		}
		expect(report.next).toContain('--refresh-units');
		const dirs = [INSTANCE, SIBLING].map(
			(name) => recordedPlanContext(name, deps).paths.instanceDir,
		);
		expect(dirs).toEqual([`/home/ded_${INSTANCE}`, `/home/ded_${SIBLING}`]);
		const commands = emitted.flatMap((e) => sudoCommands(e.text));
		expect(commands.length).toBeGreaterThan(3);
		expect(offending(emitted, dirs)).toEqual([]);
	});

	test("(c) the update run: every host_units state that offers the re-render offers THE VERB, never the manifest's old in-tree command", async () => {
		const names = plantTree();
		const manifestPath = join(base, 'zzupd-manifest.json');
		const templateOnHost = (stale: boolean) => async (path: string) => {
			if (path === manifestPath) return readFileSync(manifestPath, 'utf8');
			if (path === '/proc/self/cgroup') return '0::/system.slice/dedalo-ts@zzupd.service\n';
			const name = path.startsWith('/etc/systemd/system/') ? path.slice(20) : '';
			if (!names.includes(name)) return null;
			return stale
				? '# an earlier render\n'
				: readFileSync(join(TREE, 'deploy/systemd', name), 'utf8').replaceAll(
						'@@PG_SERVICE@@',
						'postgresql.service',
					);
		};
		const states: HostUnitsState[] = [];
		writeFileSync(manifestPath, manifest());
		states.push(
			await readHostUnitsState({ manifestPath, readText: templateOnHost(true), source: TREE }),
		);
		writeFileSync(manifestPath, manifest({ planned: undefined }));
		states.push(
			await readHostUnitsState({ manifestPath, readText: templateOnHost(false), source: TREE }),
		);
		states.push(
			await readHostUnitsState({ manifestPath: '', readText: templateOnHost(true), source: TREE }),
		);
		states.push(
			await readHostUnitsState({
				manifestPath: join(base, 'absent.json'),
				readText: async (path) =>
					path.endsWith('absent.json') ? null : templateOnHost(true)(path),
				source: TREE,
			}),
		);
		expect(states.map((s) => s.kind)).toEqual([
			'differs',
			'manifest_predates_plan',
			'legacy',
			'manifest_unreadable',
		]);
		const emitted: Emitted[] = [];
		for (const state of states) {
			const verdict = await hostUnitsEmitted(state);
			expect(verdict.detail, state.kind).toContain('--refresh-units');
			emitted.push({ emitter: `host_units ${state.kind}`, text: verdict.detail });
			if (state.kind !== 'manifest_unreadable') {
				expect(verdict.offer, state.kind).toMatch(VERB);
				expect(verdict.offer).toContain('--instance zzupd');
				emitted.push({ emitter: `host_units ${state.kind} offer`, text: verdict.offer ?? '' });
			}
		}
		expect(offending(emitted, [INSTALL_FOLDER])).toEqual([]);
	});

	test('(d) the boot refusal: every manifest failure that names the re-render names THE VERB', () => {
		const file = (name: string, text: string) => {
			const path = join(base, name);
			writeFileSync(path, text);
			return path;
		};
		const media = (value: string): ConfiguredWritablePath => ({
			label: 'MEDIA_PATH',
			path: value,
			key: 'MEDIA_PATH',
			value,
		});
		const refusals = [
			writableRootsRefusal(join(base, 'no_such.json'), []),
			writableRootsRefusal(file('bad.json', '{ not json'), []),
			// planned place the units predate (unrendered)
			writableRootsRefusal(
				file('unrendered.json', manifest({ read_write_paths: [INSTALL_FOLDER] })),
				[media('/srv/dedalo/zzupd/dedalo/media')],
			),
			// a manifest older than `planned`: the re-render writes the places in
			writableRootsRefusal(file('predates.json', manifest({ planned: undefined })), [
				media('/data/elsewhere/media'),
			]),
		];
		const emitted = refusals.map((text, at) => ({
			emitter: `boot refusal ${at}`,
			text: text ?? '',
		}));
		for (const { emitter, text } of emitted) expect(text, emitter).toContain('--refresh-units');
		expect(offending(emitted, [INSTALL_FOLDER])).toEqual([]);
	});

	test('(d2) the verb itself: its refusal names the bootstrap form, never a file of the instance', () => {
		const host = sceneHost(base);
		let refusal = '';
		try {
			refreshUnitsVerb(INSTANCE, {
				fs: hostFs(host.root, join(host.root, SCRATCH_DIR, 'owners.json')),
				readRecord: readRecordOver(host),
				systemctl: () => undefined,
				source: host.source,
				stageRoot: join(host.root, VERIFIED_STAGE_ROOT),
				stageUid: process.getuid?.() ?? 0,
			});
		} catch (error) {
			refusal = (error as Error).message;
		}
		expect(refusal).toContain('sudo sh install.sh --release');
		expect(
			offending(
				[{ emitter: 'verb refusal', text: refusal }],
				[`/home/ded_${INSTANCE}`, host.source],
			),
		).toEqual([]);
	});

	test('(e) the docs: no sudo command runs a file of an instance folder, and none names the retired in-tree script', () => {
		const docs: string[] = [join(REPO_ROOT, 'engineering/PRODUCTION.md')];
		for (const entry of readdirSync(join(REPO_ROOT, 'docs'), {
			recursive: true,
			withFileTypes: true,
		})) {
			if (entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'change_log.md') {
				docs.push(join(entry.parentPath, entry.name));
			}
		}
		// the docs' spellings of an instance folder (placeholders and the default layout)
		const INSTANCE_FOLDER_SPELLINGS = /^(?:<tree>|<dir>|<install_dir>|@@DIR@@|\/home\/ded_)/;
		const found: string[] = [];
		for (const path of docs) {
			const text = readFileSync(path, 'utf8');
			if (text.includes('host_units_refresh'))
				found.push(`${relative(REPO_ROOT, path)}: host_units_refresh`);
			for (const tokens of sudoCommands(text)) {
				if (!runsAsRoot(tokens)) continue;
				const bad = tokens
					.map((t) => t.replace(/^[^=]*=/, '').replace(/^["']|["']$/g, ''))
					.filter((t) => INSTANCE_FOLDER_SPELLINGS.test(t));
				if (bad.length > 0) found.push(`${relative(REPO_ROOT, path)}: ${tokens.join(' ')}`);
			}
		}
		expect(found).toEqual([]);
	});

	test('(f) census: every file naming a sudo command is enrolled or exempt with a reason', () => {
		const expected = [...ENROLLED, ...Object.keys(EXEMPT)].sort();
		expect(censusFiles()).toEqual(expected);
		for (const reason of Object.values(EXEMPT)) expect(reason.length).toBeGreaterThan(10);
	});
});

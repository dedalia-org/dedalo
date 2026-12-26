/**
 * INSTALL STATE at boot — `src/config/install_state.ts` (UNCONFIGURED,
 * notInstalledRefusal, NOT_INSTALLED_EXIT_CODE). Successor of install_mode_boot
 * (2026-10-12, WC-2026-10-12-install-surface-removed): there is no install mode any
 * more — a box that is not installed refuses to start. This gate holds the PREDICATE
 * in fresh child processes (both values are decided at import, so each case gets
 * its own environment); no_install_surface_tripwire spawns the real server and holds
 * the boot outcome (exit code, no listener, no write).
 *
 * The four required keys are blanked to '' in the child env: process env wins over
 * `../private/.env` in readEnv, and '' reads as unset regardless of the dev
 * machine's real `.env`. DEDALO_PRIVATE_DIR points at an EMPTY scratch dir (no
 * `.env` there), DEDALO_TS_STATE_PATH at a scratch state file per case.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from '@babel/parser';
import { config } from '../../src/config/config.ts';
import { unitsRefreshClause } from '../../src/config/units_refresh_command.ts';
import { RUNTIME_PATH_CENSUS } from '../../src/core/install/runtime_paths.ts';
import {
	type ConfiguredWritablePath,
	configuredWritablePaths,
	manifestCarriesPlan,
	PLANNED_KEYS,
	parseWritableRootsManifest,
	pathUnderRoot,
	violationClass,
	type WritableRootsManifest,
	writableRootsRefusal,
	writableRootsViolations,
} from '../../src/core/install/writable_roots.ts';
import { type AstNode, readsProperty, walkAst } from '../helpers/ast_walk.ts';

const STATE_MODULE = resolve(import.meta.dir, '../../src/config/install_state.ts');
const CONFIG_MODULE = resolve(import.meta.dir, '../../src/config/config.ts');
const SCRATCH = mkdtempSync(join(tmpdir(), 'dedalo_zzisb_install_state_'));
const PRIVATE_DIR = join(SCRATCH, 'private');
mkdirSync(PRIVATE_DIR, { recursive: true });

afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

const BLANK = { ENTITY: '', DB_NAME: '', DB_HOST: '', DB_USER: '' };
const CONFIGURED = { ENTITY: 'zzisb', DB_NAME: 'zzisb', DB_HOST: 'localhost', DB_USER: 'zzisb' };

/** A scratch state file carrying `status` (undefined = no file at all). */
function statePath(name: string, status?: string): string {
	const path = join(SCRATCH, `${name}.json`);
	if (status !== undefined) writeFileSync(path, JSON.stringify({ install_status: status }));
	return path;
}

/** Import install_state in a child with `env`; its UNCONFIGURED + refusal. */
function probe(env: Record<string, string>): {
	unconfigured: boolean;
	refusal: string | null;
	exitCode: number;
} {
	const program = `const m = await import(${JSON.stringify(STATE_MODULE)});
		console.log(JSON.stringify({ unconfigured: m.UNCONFIGURED, refusal: m.notInstalledRefusal(), exitCode: m.NOT_INSTALLED_EXIT_CODE }));`;
	const proc = Bun.spawnSync(['bun', '-e', program], {
		env: { ...process.env, DEDALO_PRIVATE_DIR: PRIVATE_DIR, ...env },
		stdout: 'pipe',
		stderr: 'pipe',
	});
	if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
	return JSON.parse(proc.stdout.toString().trim().split('\n').at(-1) ?? '');
}

describe('UNCONFIGURED and the refusal', () => {
	test('the exit code is EX_CONFIG (78): not the restart code, not a crash, not success', () => {
		const result = probe({ ...BLANK, DEDALO_TS_STATE_PATH: statePath('none') });
		expect(result.exitCode).toBe(78);
		expect([0, 1, 75]).not.toContain(result.exitCode);
	});

	test('no keys, no state → not installed: run the installer', () => {
		const result = probe({ ...BLANK, DEDALO_TS_STATE_PATH: statePath('none') });
		expect(result.unconfigured).toBe(true);
		expect(result.refusal).toStartWith('not installed:');
		expect(result.refusal).toContain('ENTITY, DB_NAME, DB_HOST, DB_USER');
		expect(result.refusal).toContain('bun run dedalo:install');
	});

	test('no keys, SEALED → configuration missing: restore .env (the seal is NOT an install mode)', () => {
		const result = probe({ ...BLANK, DEDALO_TS_STATE_PATH: statePath('sealed', 'sealed') });
		expect(result.unconfigured).toBe(true);
		expect(result.refusal).toStartWith('configuration missing:');
		expect(result.refusal).toContain('Restore .env from backup');
	});

	test('no keys, a .env with content but none of the four → incomplete: do not reinstall', () => {
		const dir = join(SCRATCH, 'private_with_env');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, '.env'), 'DEDALO_SOME_OTHER_KEY=1\n');
		const result = probe({
			...BLANK,
			DEDALO_PRIVATE_DIR: dir,
			DEDALO_TS_STATE_PATH: statePath('none'),
		});
		expect(result.refusal).toStartWith('configuration incomplete:');
		expect(result.refusal).toContain('do not reinstall');
	});

	test('keys set + any install_status other than sealed → install not finished: --resume', () => {
		for (const status of ['terminal_installing', 'configured', 'installing', 'zzisb-garbage']) {
			const result = probe({ ...CONFIGURED, DEDALO_TS_STATE_PATH: statePath(status, status) });
			expect(result.unconfigured, status).toBe(false);
			expect(result.refusal, status).toStartWith('install not finished');
			expect(result.refusal, status).toContain('--resume');
		}
	});

	test('keys set + sealed, or no state file, or a garbled one → null (boot)', () => {
		const garbled = join(SCRATCH, 'garbled.json');
		writeFileSync(garbled, '{ not json');
		for (const path of [statePath('sealed', 'sealed'), statePath('none'), garbled]) {
			expect(probe({ ...CONFIGURED, DEDALO_TS_STATE_PATH: path }).refusal, path).toBeNull();
		}
	});
});

describe('the config import on a box that is not installed', () => {
	/** Import config in a child; ok + the resolved entity. */
	function importConfig(env: Record<string, string>): {
		ok: boolean;
		stdout: string;
		stderr: string;
	} {
		const proc = Bun.spawnSync(
			[
				'bun',
				'-e',
				`const { config } = await import(${JSON.stringify(CONFIG_MODULE)}); console.log(JSON.stringify({ entity: config.entity, database: config.db.database }));`,
			],
			{
				env: { ...process.env, DEDALO_PRIVATE_DIR: PRIVATE_DIR, ...env },
				stdout: 'pipe',
				stderr: 'pipe',
			},
		);
		return {
			ok: proc.exitCode === 0,
			stdout: proc.stdout.toString().trim(),
			stderr: proc.stderr.toString(),
		};
	}

	test('UNCONFIGURED (sealed or not) imports on sentinels — so the server can reach its refusal', () => {
		for (const path of [statePath('none'), statePath('sealed', 'sealed')]) {
			const result = importConfig({ ...BLANK, DEDALO_TS_STATE_PATH: path });
			expect(result.ok, result.stderr.slice(-800)).toBe(true);
			expect(JSON.parse(result.stdout.split('\n').at(-1) ?? '')).toEqual({
				entity: 'install',
				database: 'dedalo_install_placeholder',
			});
		}
	});

	test('PARTIAL config still throws the precise missing-key error (misconfigured, not unconfigured)', () => {
		const result = importConfig({
			...BLANK,
			ENTITY: 'zzisb',
			DEDALO_TS_STATE_PATH: statePath('none'),
		});
		expect(result.ok).toBe(false);
		// Which key is named first depends on the config build order; the shape is the law.
		expect(result.stderr).toMatch(/Missing required config key '[A-Z_]+'/);
	});
});

/**
 * THE WRITABLE ROOTS (owner ruling C32, 2026-11-13 — src/core/install/writable_roots.ts):
 * under ProtectSystem=strict the engine may write only the roots its drop-in
 * opened; the installer's manifest names them, and a configured path outside
 * them is a boot REFUSAL (exit 78) naming the root re-render command — never
 * an EROFS at the first write.
 */
describe("the writable roots: a configured path outside the unit's roots refuses the boot (C32)", () => {
	const manifest = (over: Record<string, unknown> = {}) =>
		JSON.stringify({
			format: 1,
			instance: 'zzisb',
			stamp: 'abcdef0123456789',
			read_write_paths: ['/home/ded_zzisb', '/srv/dedalo/zzisb', '/run/dedalo-zzisb', '/tmp'],
			refresh:
				'sudo /opt/dedalo/bun/1.4.4/bun run /home/ded_zzisb/dedalo/scripts/ops/host_units_refresh.ts --instance zzisb',
			...over,
		});
	const file = (name: string, text: string): string => {
		const path = join(SCRATCH, name);
		writeFileSync(path, text);
		return path;
	};
	const inside: ConfiguredWritablePath[] = [
		{ label: 'the private directory', path: '/home/ded_zzisb/private' },
		{ label: 'MEDIA_PATH', path: '/srv/dedalo/zzisb/dedalo/media' },
		{ label: 'SERVER_UNIX_SOCKET (its directory)', path: '/run/dedalo-zzisb' },
		{ label: 'the temp directory', path: '/tmp' },
	];

	test('every configured path under a listed root → null (the boot proceeds)', () => {
		expect(writableRootsRefusal(file('ok.json', manifest()), inside)).toBeNull();
	});

	test('no manifest named (docker, trial, developer) → null: no check', () => {
		expect(writableRootsRefusal(undefined, inside)).toBeNull();
		expect(writableRootsRefusal('', inside)).toBeNull();
	});

	test('a path outside every root → the refusal names the path, the roots and a remedy', () => {
		const moved = [...inside, { label: 'MEDIA_PATH', path: '/data/museum/dedalo/media' }];
		const refusal = writableRootsRefusal(file('moved.json', manifest()), moved);
		expect(refusal).not.toBeNull();
		expect(refusal).toContain('MEDIA_PATH /data/museum/dedalo/media');
		expect(refusal).toContain('ProtectSystem=strict');
		expect(refusal).toContain('/home/ded_zzisb /srv/dedalo/zzisb /run/dedalo-zzisb /tmp');
		// RCD-33: no `planned` map in this manifest → the remedy is to move it under a root,
		// never the re-render (which renders the plan again, not .env)
		expect(refusal).toContain('Move MEDIA_PATH back under a listed root in .env');
		expect(refusal).not.toContain('--refresh-units');
		// the paths that ARE under a root are not named
		expect(refusal).not.toContain('/srv/dedalo/zzisb/dedalo/media');
	});

	test('a sibling prefix is not "under" (/home/ded_zzisb2 vs /home/ded_zzisb); the root itself is', () => {
		expect(pathUnderRoot('/home/ded_zzisb2/private', '/home/ded_zzisb')).toBe(false);
		expect(pathUnderRoot('/home/ded_zzisb', '/home/ded_zzisb')).toBe(true);
		expect(pathUnderRoot('/x', '/')).toBe(true);
		expect(
			writableRootsViolations(['/home/ded_zzisb'], [{ label: 'HOME', path: '/home/ded_zzisb2' }]),
		).toEqual(['HOME /home/ded_zzisb2']);
	});

	test('a media folder linked to a volume outside the roots refuses the boot; one linked inside them does not (RDA-897)', () => {
		const at = join(realpathSync(SCRATCH), 'rda897');
		const [home, volume] = [join(at, 'home'), join(at, 'volume')];
		const media = join(home, 'media');
		for (const dir of [join(media, 'image'), join(home, 'spare/av'), join(volume, 'av')])
			mkdirSync(dir, { recursive: true });
		writeFileSync(join(volume, 'note.txt'), '');
		const roots = (list: string[]) =>
			file('rda897.json', manifest({ read_write_paths: list, planned: { MEDIA_PATH: media } }));
		const refusal = (root = media, list = [home]) =>
			writableRootsRefusal(roots(list), [
				{ label: 'MEDIA_PATH', path: root, key: 'MEDIA_PATH', value: root },
			]);

		// inside the roots, dangling, and a link to a file: nothing the unit would refuse as a folder
		symlinkSync(join(home, 'spare/av'), join(media, 'av'));
		symlinkSync(join(volume, 'gone'), join(media, 'dangling'));
		symlinkSync(join(volume, 'note.txt'), join(media, 'note.txt'));
		expect(refusal()).toBeNull();
		// a root that is itself reached through a link: the unit opens its real place
		symlinkSync(home, join(at, 'home_link'));
		expect(refusal(join(at, 'home_link/media'), [join(at, 'home_link')])).toBeNull();

		// outside: named with its target and the one remedy that works
		rmSync(join(media, 'av'));
		symlinkSync(join(volume, 'av'), join(media, 'av'));
		const linked = refusal();
		expect(linked).toContain(`MEDIA_PATH/av (a symbolic link to ${join(volume, 'av')})`);
		expect(linked).toContain(
			`Replace the link with a mount of that volume at ${join(media, 'av')}`,
		);
		expect(linked).not.toContain('in .env');
		expect(linked).not.toContain('--refresh-units');
		expect(linked).not.toContain('note.txt');

		// the media root itself
		symlinkSync(volume, join(home, 'media_link'));
		expect(refusal(join(home, 'media_link'))).toContain(
			`MEDIA_PATH (a symbolic link to ${volume})`,
		);
	});

	test('a manifest that is named but missing, not JSON, or malformed → refused (fail closed), naming the re-render script', () => {
		const missing = writableRootsRefusal(join(SCRATCH, 'no_such_manifest.json'), inside);
		expect(missing).toMatch(/cannot be read \(ENOENT\)/);
		// RCD-04: the installer's verb, never a script of the instance's tree
		expect(missing).toContain('--refresh-units');
		expect(missing).not.toContain('host_units_refresh');
		expect(writableRootsRefusal(file('bad.json', '{ not json'), inside)).toMatch(
			/malformed \(not JSON\)/,
		);
		for (const [name, over, why] of [
			['format', { format: 2 }, 'format 2, expected 1'],
			['instance', { instance: '' }, 'no instance'],
			['refresh', { refresh: '' }, 'no refresh command'],
			[
				'roots',
				{ read_write_paths: [] },
				'read_write_paths is not a non-empty list of absolute paths',
			],
			[
				'relative',
				{ read_write_paths: ['home/x'] },
				'read_write_paths is not a non-empty list of absolute paths',
			],
		] as const) {
			expect(parseWritableRootsManifest(manifest(over)), name).toBe(why);
			expect(writableRootsRefusal(file(`${name}.json`, manifest(over)), inside)).toContain(why);
		}
		const parsed = parseWritableRootsManifest(manifest());
		expect(typeof parsed).toBe('object');
		expect((parsed as { instance: string }).instance).toBe('zzisb');
	});
});

/**
 * RCD-33 (2026-11-28): THE REMEDY FIXES THE CAUSE. The re-render command
 * renders the install's PLAN (frozen answers), never `.env` — so for a
 * MEDIA_PATH / DEDALO_BACKUP_DIR / SERVER_UNIX_SOCKET moved in `.env` it renders
 * the very same roots and the next boot refuses again (exit 78 → refresh →
 * exit 78, the instance down until the operator guesses the revert). The
 * manifest now carries the plan's places (`planned`); the refusal names, per
 * path, the remedy that works: put a moved planned key back (other storage is
 * mounted at the planned place), re-render only a planned place the units
 * predate, move any other path under a listed root.
 */
describe('RCD-33: the writable-roots refusal names a remedy that fixes the cause', () => {
	// what a manifest rendered before RCD-04 holds — the refusal DERIVES the verb instead (OFFERED)
	const REFRESH =
		'sudo /opt/dedalo/bun/1.4.4/bun run /home/ded_rcdi33/dedalo/scripts/ops/host_units_refresh.ts --instance rcdi33';
	const OFFERED = unitsRefreshClause('rcdi33');
	const PLANNED = {
		MEDIA_PATH: '/srv/dedalo/rcdi33/dedalo/media',
		DEDALO_BACKUP_DIR: '/home/ded_rcdi33/backups/db',
		SERVER_UNIX_SOCKET: '/run/dedalo-rcdi33/dedalo_ts.sock',
	};
	const manifestText = (over: Record<string, unknown> = {}) =>
		JSON.stringify({
			format: 1,
			instance: 'rcdi33',
			stamp: 'abcdef0123456789',
			read_write_paths: ['/home/ded_rcdi33', '/srv/dedalo/rcdi33', '/run/dedalo-rcdi33', '/tmp'],
			refresh: REFRESH,
			planned: PLANNED,
			...over,
		});
	const file = (name: string, text: string): string => {
		const path = join(SCRATCH, `rcd33_${name}`);
		writeFileSync(path, text);
		return path;
	};
	const media = (value: string): ConfiguredWritablePath => ({
		label: 'MEDIA_PATH',
		path: value,
		key: 'MEDIA_PATH',
		value,
	});
	const base: ConfiguredWritablePath[] = [
		{ label: 'the private directory', path: '/home/ded_rcdi33/private' },
		{
			label: 'SERVER_UNIX_SOCKET (its directory)',
			path: '/run/dedalo-rcdi33',
			key: 'SERVER_UNIX_SOCKET',
			value: '/run/dedalo-rcdi33/dedalo_ts.sock',
		},
	];

	test('MEDIA_PATH moved in .env: the remedy is to set it back to the planned place (or mount there) — NOT the re-render, which renders the same roots', () => {
		const refusal = writableRootsRefusal(file('moved.json', manifestText()), [
			...base,
			media('/data/museum/dedalo/media'),
		]) as string;
		expect(refusal).toContain('MEDIA_PATH /data/museum/dedalo/media lies outside');
		expect(refusal).toContain('MEDIA_PATH=/srv/dedalo/rcdi33/dedalo/media in .env again');
		expect(refusal).toContain('mount it at /srv/dedalo/rcdi33/dedalo/media');
		// the command that cannot fix it is NOT offered
		expect(refusal).not.toContain('--refresh-units');
	});

	test('the planned key compares by resolved value (a trailing slash is the planned place, not a move)', () => {
		expect(violationClass(media('/srv/dedalo/rcdi33/dedalo/media'), PLANNED)).toBe('unrendered');
		expect(
			violationClass(
				{ ...media('/srv/dedalo/rcdi33/dedalo/media'), value: '/srv/dedalo/rcdi33/dedalo/media' },
				{
					MEDIA_PATH: '/srv/dedalo/rcdi33/dedalo/media/',
				},
			),
		).toBe('unrendered');
		expect(violationClass(media('/data/m'), PLANNED)).toBe('moved');
		expect(violationClass(media('/data/m'), {})).toBe('moved');
		expect(violationClass({ label: 'MEDIA_PATH', path: '/data/m' }, PLANNED)).toBe('unplanned');
		expect(violationClass({ label: 'DEDALO_GEOIP_DIR', path: '/data/geoip' }, PLANNED)).toBe(
			'unplanned',
		);
	});

	test('a planned place the units predate (value = plan, roots lack it): the re-render IS the remedy', () => {
		const refusal = writableRootsRefusal(
			file(
				'stale.json',
				manifestText({ read_write_paths: ['/home/ded_rcdi33', '/run/dedalo-rcdi33', '/tmp'] }),
			),
			[...base, media(PLANNED.MEDIA_PATH)],
		) as string;
		expect(refusal).toContain(`MEDIA_PATH ${PLANNED.MEDIA_PATH} lies outside`);
		expect(refusal).toContain(`re-render the units as root — ${OFFERED}`);
		expect(refusal).not.toContain('in .env again');
	});

	test('an instance installed by hand is sent to the manual page, never to the verb that refuses it', () => {
		const uncovered = { read_write_paths: ['/home/ded_rcdi33', '/run/dedalo-rcdi33', '/tmp'] };
		const { planned: _dropped, ...legacy } = JSON.parse(
			manifestText({ stamp: 'manual' }),
		) as Record<string, unknown>;
		const refusals = [
			writableRootsRefusal(
				file('manual_stale.json', manifestText({ stamp: 'manual', ...uncovered })),
				[...base, media(PLANNED.MEDIA_PATH)],
			),
			writableRootsRefusal(file('manual_legacy.json', JSON.stringify(legacy)), [
				...base,
				media('/data/m'),
			]),
		];
		for (const refusal of refusals) {
			expect(refusal).toContain('docs/install/manual_install.md#manual-host_units');
			expect(refusal).toContain('`systemctl daemon-reload`');
			expect(refusal).not.toContain('--refresh-units');
		}
		// a manifest nobody can read hides which kind it is: both remedies are named
		const unreadable = writableRootsRefusal(file('manual_bad.json', '{'), base);
		expect(unreadable).toContain('--refresh-units');
		expect(unreadable).toContain('docs/install/manual_install.md#manual-host_units');
	});

	test('an unplanned path (an export dir moved): move it under a listed root; the re-render is said NOT to open it', () => {
		const refusal = writableRootsRefusal(file('unplanned.json', manifestText()), [
			...base,
			{ label: 'DEDALO_EXPORT_ARTIFACTS_DIR', path: '/data/exports' },
		]) as string;
		expect(refusal).toContain('Move DEDALO_EXPORT_ARTIFACTS_DIR back under a listed root in .env');
		expect(refusal).toContain('a re-render cannot open a new place');
		expect(refusal).not.toContain('--refresh-units');
	});

	test('several classes at once: each path gets its own remedy, moved first', () => {
		const refusal = writableRootsRefusal(file('mixed.json', manifestText()), [
			...base,
			media('/data/m'),
			{
				label: 'DEDALO_BACKUP_DIR',
				path: '/data/b',
				key: 'DEDALO_BACKUP_DIR',
				value: '/data/b',
			},
			{ label: 'DEDALO_GEOIP_DIR', path: '/data/geoip' },
		]) as string;
		expect(refusal).toContain('lie outside');
		expect(refusal).toContain('MEDIA_PATH=/srv/dedalo/rcdi33/dedalo/media in .env again');
		expect(refusal).toContain('DEDALO_BACKUP_DIR=/home/ded_rcdi33/backups/db in .env again');
		expect(refusal).toContain('Move DEDALO_GEOIP_DIR back under a listed root');
		expect(refusal.indexOf('MEDIA_PATH=/srv')).toBeLessThan(
			refusal.indexOf('Move DEDALO_GEOIP_DIR'),
		);
		expect(refusal.endsWith('Then start the instance again')).toBe(true);
	});

	test('a manifest before `planned` (2026-11-13 render): still parsed; a moved planned key is still told to go BACK, and — the value unknown to it — the re-render that writes the value into the manifest is named (RCD-33 review)', () => {
		const { planned: _dropped, ...legacy } = JSON.parse(manifestText()) as Record<string, unknown>;
		const parsed = parseWritableRootsManifest(JSON.stringify(legacy));
		expect(typeof parsed).toBe('object');
		expect((parsed as { planned: unknown }).planned).toEqual({});
		const refusal = writableRootsRefusal(file('legacy.json', JSON.stringify(legacy)), [
			...base,
			media('/data/m'),
		]) as string;
		expect(refusal).toContain(
			'MEDIA_PATH is an install answer (the plan puts it at the value the install wrote;',
		);
		expect(refusal).toContain(
			'set MEDIA_PATH in .env back to the value the install wrote — to use other storage, mount it at that place',
		);
		expect(refusal).not.toContain('Move MEDIA_PATH');
		// the value is unknown to this manifest: the re-render writes the plan's places in, and the
		// next start names it (RED before: no re-render named, the operator left with no value)
		expect(refusal).toContain(
			`(this manifest predates the plan's places, so it cannot name that value: re-render the units as root — ${OFFERED} — and the next start names it)`,
		);
		expect(manifestCarriesPlan(parsed as WritableRootsManifest)).toBe(false);
		// a partial map is not the plan either (the render writes every planned key)
		expect(manifestCarriesPlan({ planned: { MEDIA_PATH: PLANNED.MEDIA_PATH } })).toBe(false);
		expect(manifestCarriesPlan({ planned: PLANNED })).toBe(true);
		// a manifest WITH the plan never names the re-render for a moved key (it would render the same roots)
		const current = writableRootsRefusal(file('current.json', manifestText()), [
			...base,
			media('/data/m'),
		]) as string;
		expect(current).not.toContain('--refresh-units');
		expect(current).not.toContain('predates');
	});

	test('a malformed `planned` refuses (fail closed)', () => {
		for (const planned of [[], 'x', null, { MEDIA_PATH: 'relative/media' }, { MEDIA_PATH: 3 }]) {
			expect(parseWritableRootsManifest(manifestText({ planned })), JSON.stringify(planned)).toBe(
				'planned is not a map of absolute paths',
			);
		}
	});

	test('the engine tags exactly the planned keys among its configured paths, with their configured values', () => {
		const keyed = configuredWritablePaths().filter((entry) => entry.key !== undefined);
		for (const entry of keyed)
			expect(PLANNED_KEYS as readonly string[]).toContain(entry.key as string);
		const mediaEntry = keyed.find((entry) => entry.key === 'MEDIA_PATH');
		if (config.media.rootPath !== null) {
			expect(mediaEntry?.value).toBe(resolve(config.media.rootPath));
		}
		// every planned key the config sets is tagged (none silently judged as 'unplanned')
		const expected = [
			config.media.rootPath ? 'MEDIA_PATH' : null,
			// unset, the census resolves the documented default (<private>/backups/db) — still
			// the planned key's place, so it is judged by its plan (RCX-186)
			'DEDALO_BACKUP_DIR',
			config.server.unixSocketPath !== '' ? 'SERVER_UNIX_SOCKET' : null,
		].filter((key) => key !== null);
		expect(keyed.map((entry) => entry.key).sort()).toEqual(expected.sort());
		expect(expected.length).toBeGreaterThan(0);
		const socket = keyed.find((entry) => entry.key === 'SERVER_UNIX_SOCKET');
		if (socket !== undefined) {
			expect(socket.value).toBe(resolve(config.server.unixSocketPath));
			expect(socket.path).toBe(resolve(config.server.unixSocketPath, '..'));
		}
		// untagged: no key without a value
		for (const entry of configuredWritablePaths().filter((e) => e.key === undefined)) {
			expect(entry.value).toBeUndefined();
		}
	});
});

const BIND_HELPERS = ['bindDevListener', 'bindSocketListener'] as const;

/**
 * Every reference to Bun's `serve` in `source`, judged by the AST: a stray is a read
 * that is not a call, a call whose innermost enclosing function is not a bind helper,
 * or a bare `Bun` (an alias / destructure that could hide one). byHelper counts the
 * calls each helper makes itself.
 */
function bunServeCallers(source: string): { strays: string[]; byHelper: Record<string, number> } {
	const program = parse(source, { sourceType: 'module', plugins: ['typescript'] })
		.program as unknown as AstNode;
	const strays: string[] = [];
	const byHelper: Record<string, number> = Object.fromEntries(BIND_HELPERS.map((h) => [h, 0]));
	const lineOf = (node: AstNode) =>
		(node.loc as { start: { line: number } } | undefined)?.start.line ?? 0;
	walkAst(program, [], (node, ancestors) => {
		// `serve` reached WITHOUT the identifier `Bun`: a value import of it from 'bun'
		// (named, aliased, default or namespace), or `globalThis['Bun']`
		if (
			node.type === 'ImportDeclaration' &&
			(node.source as AstNode).value === 'bun' &&
			node.importKind !== 'type'
		) {
			for (const spec of node.specifiers as AstNode[]) {
				const imported = (spec.imported as AstNode | undefined)?.name;
				if (spec.type !== 'ImportSpecifier' || imported === 'serve') {
					strays.push(
						`'bun' import ${spec.type}${imported ? ` ${imported}` : ''} (line ${lineOf(spec)})`,
					);
				}
			}
			return;
		}
		if (node.type === 'StringLiteral' && node.value === 'Bun') {
			const parent = ancestors[ancestors.length - 1];
			if (parent?.type === 'MemberExpression' && parent.property === node) {
				strays.push(`['Bun'] member read (line ${lineOf(node)})`);
			}
			return;
		}
		if (node.type !== 'Identifier' || node.name !== 'Bun') return;
		const parent = ancestors[ancestors.length - 1];
		// a type position (`typeof Bun.serve`) calls nothing
		if (parent?.type === 'TSQualifiedName' || parent?.type === 'TSTypeQuery') return;
		if (parent?.type !== 'MemberExpression' || parent.object !== node) {
			strays.push(`Bun read bare (line ${lineOf(node)})`);
			return;
		}
		// a computed key that is not a literal may BE 'serve'
		const key = parent.property as AstNode;
		if (parent.computed === true && key.type !== 'StringLiteral') {
			strays.push(`Bun[<computed>] read (line ${lineOf(node)})`);
			return;
		}
		if (!readsProperty(parent, 'serve')) return;
		const call = ancestors[ancestors.length - 2];
		if (call?.type !== 'CallExpression' || call.callee !== parent) {
			strays.push(`Bun.serve read without a call (line ${lineOf(node)})`);
			return;
		}
		const fn = [...ancestors]
			.reverse()
			.find((a) =>
				[
					'FunctionDeclaration',
					'FunctionExpression',
					'ArrowFunctionExpression',
					'ObjectMethod',
					'ClassMethod',
				].includes(a.type),
			);
		const name =
			fn?.type === 'FunctionDeclaration' ? ((fn.id as AstNode | null)?.name as string) : undefined;
		if (name !== undefined && name in byHelper) {
			byHelper[name] = (byHelper[name] ?? 0) + 1;
			return;
		}
		const where =
			fn === undefined
				? 'module scope'
				: (name ?? (fn.type === 'ArrowFunctionExpression' ? 'arrow function' : fn.type));
		strays.push(`Bun.serve( called in ${where} (line ${lineOf(node)})`);
	});
	return { strays, byHelper };
}

/**
 * WHO RAISES A LISTENER, judged by the AST: the doors are the bind helpers plus,
 * transitively, every function declaration that calls a door. Every reference to a
 * door must be a CALL whose innermost enclosing function declaration is another door
 * or startServer — and in startServer it must come AFTER its one
 * `refuseBootOutsideWritableRoots()` call. Returns the strays and the doors startServer
 * calls (sorted). review of 3915d84394: the old leg read only the FIRST spelling of
 * `bindSocketListener(` in startServer, so `early()` → bindDevListener before the
 * refusal stayed green.
 */
function listenerReach(source: string): { strays: string[]; fromStartServer: string[] } {
	const program = parse(source, { sourceType: 'module', plugins: ['typescript'] })
		.program as unknown as AstNode;
	const lineOf = (node: AstNode) =>
		(node.loc as { start: { line: number } } | undefined)?.start.line ?? 0;
	type Ref = { name: string; called: boolean; owner: string | undefined; at: number; line: number };
	const refs: Ref[] = [];
	const refusals: number[] = [];
	walkAst(program, [], (node, ancestors) => {
		const owner = [...ancestors].reverse().find((a) => a.type === 'FunctionDeclaration') as
			| AstNode
			| undefined;
		const ownerName = (owner?.id as AstNode | null | undefined)?.name as string | undefined;
		if (node.type === 'CallExpression') {
			const callee = node.callee as AstNode;
			if (
				callee.type === 'Identifier' &&
				callee.name === 'refuseBootOutsideWritableRoots' &&
				ownerName === 'startServer'
			) {
				refusals.push(node.start as number);
			}
			return;
		}
		if (node.type !== 'Identifier') return;
		const parent = ancestors[ancestors.length - 1];
		// the declaration's own name, and a property key / member name, are not references
		if (parent?.type === 'FunctionDeclaration' && parent.id === node) return;
		if (parent?.type === 'MemberExpression' && parent.property === node && parent.computed !== true)
			return;
		if (
			(parent?.type === 'ObjectProperty' || parent?.type === 'ObjectMethod') &&
			parent.key === node &&
			parent.computed !== true
		)
			return;
		refs.push({
			name: node.name as string,
			called: parent?.type === 'CallExpression' && parent.callee === node,
			owner: ownerName,
			at: node.start as number,
			line: lineOf(node),
		});
	});
	const doors = new Set<string>(BIND_HELPERS);
	for (let grew = true; grew; ) {
		grew = false;
		for (const ref of refs) {
			if (
				doors.has(ref.name) &&
				ref.owner !== undefined &&
				ref.owner !== 'startServer' &&
				!doors.has(ref.owner)
			) {
				doors.add(ref.owner);
				grew = true;
			}
		}
	}
	const strays: string[] = [];
	if (refusals.length !== 1) strays.push(`startServer calls the refusal ${refusals.length} times`);
	const refusal = refusals[0] ?? Number.POSITIVE_INFINITY;
	const fromStartServer = new Set<string>();
	for (const ref of refs.filter((r) => doors.has(r.name))) {
		if (!ref.called) strays.push(`${ref.name} referenced without a call (line ${ref.line})`);
		else if (ref.owner === undefined)
			strays.push(`${ref.name}( at module scope (line ${ref.line})`);
		else if (ref.owner === 'startServer') {
			if (ref.at < refusal) strays.push(`${ref.name}( before the refusal (line ${ref.line})`);
			fromStartServer.add(ref.name);
		}
	}
	return { strays, fromStartServer: [...fromStartServer].sort() };
}

/**
 * THE WIRING (review 2026-11-14): the pure predicate above proves what a refusal
 * SAYS; nothing proved the engine ASKS it. A refactor that drops
 * `refuseBootOutsideWritableRoots()` from startServer, or moves it after the
 * listener and the boot writers, left every gate green — and the C32 promise
 * (a path outside the roots fails at BOOT, never at its first write under
 * ProtectSystem=strict) would be false. Source-pinned: the call sits in
 * startServer after the install-state refusal and BEFORE the dev-listener
 * resolution, the smoke-boot branch and the first `Bun.serve(`.
 */
describe('the writable-roots refusal is WIRED into startServer, before any listener or boot writer', () => {
	const source = readFileSync(resolve(import.meta.dir, '../../src/server.ts'), 'utf8');
	const body = source.slice(source.indexOf('export async function startServer()'));

	test('startServer calls refuseBootOutsideWritableRoots() exactly once, imported from core/install/writable_roots.ts', () => {
		expect(source).toContain(
			"import { refuseBootOutsideWritableRoots } from './core/install/writable_roots.ts';",
		);
		expect(body.indexOf('export async function startServer()')).toBe(0);
		expect(body.split('refuseBootOutsideWritableRoots();').length - 1).toBe(1);
	});

	test('the call follows the install-state refusal and precedes the dev listener, the smoke-boot branch and the first Bun.serve(', () => {
		const at = (needle: string): number => {
			const index = body.indexOf(needle);
			expect(index, `startServer no longer contains ${needle}`).toBeGreaterThan(-1);
			return index;
		};
		const refusal = at('refuseBootOutsideWritableRoots();');
		expect(refusal).toBeGreaterThan(at('refuseBootWhenNotInstalled();'));
		expect(refusal).toBeLessThan(at('resolveDevListenerOrRefuse('));
		expect(refusal).toBeLessThan(at("readEnv('DEDALO_SMOKE_BOOT')"));
		// 2026-12-12 (listen first): the FIRST listener may be the HOLDING one the
		// preamble raises (bootHoldFor), then the real one (bindSocketListener)
		expect(refusal).toBeLessThan(at('bootHoldFor('));
		expect(refusal).toBeLessThan(at('bindSocketListener('));
	});

	// AST, not text (review e28db3fca0): the old leg counted `Bun.serve(` spellings
	// and checked each sat AFTER a helper's start and before startServer — a serve in
	// any function declared between the helpers and startServer passed. Now: every
	// reference to Bun's `serve` (dot or bracket) is a CALL whose INNERMOST enclosing
	// function is one of the two bind helpers; `Bun` is never aliased or destructured
	// (a `const { serve } = Bun` would hide a call); each helper holds ≥1 call.
	test('every Bun.serve( call in server.ts is made by bindSocketListener / bindDevListener themselves (AST)', () => {
		expect(bunServeCallers(source)).toEqual({
			strays: [],
			byHelper: { bindDevListener: 1, bindSocketListener: 1 },
		});
	});

	test('every listener door (bind helpers + their callers, transitively) is called from startServer only AFTER the refusal (AST)', () => {
		expect(listenerReach(source)).toEqual({
			strays: [],
			fromStartServer: ['bindDevListener', 'bindSocketListener', 'bootHoldFor'],
		});
	});

	test('control: the door reader sees an early caller, a passed door, a module-scope call', () => {
		const planted = [
			'function bindSocketListener() {}',
			'function bindDevListener() {}',
			'function early() { return bindDevListener(); }',
			'const later = () => bindSocketListener();',
			'export async function startServer() {',
			'	early();',
			'	refuseBootOutsideWritableRoots();',
			'	run(bindSocketListener);',
			'	bindSocketListener();',
			'}',
		].join('\n');
		expect(listenerReach(planted)).toEqual({
			strays: [
				'bindSocketListener( at module scope (line 4)',
				'early( before the refusal (line 6)',
				'bindSocketListener referenced without a call (line 8)',
			],
			fromStartServer: ['bindSocketListener', 'early'],
		});
		expect(listenerReach('export async function startServer() {}').strays).toEqual([
			'startServer calls the refusal 0 times',
		]);
	});

	test('control: the reader sees a serve outside the helpers, an alias and a destructure', () => {
		const planted = [
			'async function bindSocketListener() { return Bun.serve({}); }',
			'function bindDevListener() { const inner = () => Bun.serve({}); return inner(); }',
			"function sneaky() { return Bun['serve']({}); }",
			'const B = Bun;',
			'const { serve } = Bun;',
			'const s = Bun.serve;',
			'type T = ReturnType<typeof Bun.serve>;',
			"import { serve as listen, Glob } from 'bun';",
			"import * as BunNs from 'bun';",
			"import type { Serve } from 'bun';",
			'function computed(k: string) { return Bun[k]({}); }',
			"function global() { return globalThis['Bun'].serve({}); }",
		].join('\n');
		expect(bunServeCallers(planted)).toEqual({
			strays: [
				'Bun.serve( called in arrow function (line 2)',
				'Bun.serve( called in sneaky (line 3)',
				'Bun read bare (line 4)',
				'Bun read bare (line 5)',
				'Bun.serve read without a call (line 6)',
				"'bun' import ImportSpecifier serve (line 8)",
				"'bun' import ImportNamespaceSpecifier (line 9)",
				'Bun[<computed>] read (line 11)',
				"['Bun'] member read (line 12)",
			],
			byHelper: { bindDevListener: 0, bindSocketListener: 1 },
		});
	});
});

/**
 * RCX-186: the configured writers are THE RUNTIME-PATH CENSUS, not a hand list.
 * The boot check once judged twelve hand-picked paths; the census
 * (src/core/install/runtime_paths.ts) names every path the engine writes, and
 * DEDALO_MEDIA_PROCESSES_DIR=/var/lib/dedalo/processes or
 * DEDALO_DIFFUSION_FILES_ROOT=/var/www/published (the catalog's own examples)
 * passed the boot and failed with EROFS at the first media job / publication.
 * Two legs: every keyed census entry aimed outside the roots is REFUSED by the
 * boot check (or is exempt WITH a reason and passes) — measured by asking the
 * check, floored; and three named keys refuse naming themselves (in-process: the
 * census reads env live). That the census lists every path the engine writes is
 * the census's own gate (runtime_paths_census_tripwire), not this one.
 */
describe('RCX-186: the writable-roots check judges the whole runtime-path census', () => {
	/** A manifest whose roots are every judged path EXCEPT those under `planted` (W8b #7). */
	const manifestSparing = (planted: string, name: string): string => {
		const manifestFile = join(SCRATCH, `w8b7_${name}.json`);
		writeFileSync(
			manifestFile,
			JSON.stringify({
				format: 1,
				instance: 'zzisb',
				stamp: 'abcdef0123456789',
				read_write_paths: configuredWritablePaths()
					.map(({ path }) => path)
					.filter((path) => !path.startsWith(planted)),
				refresh: 'x',
				planned: {},
			}),
		);
		return manifestFile;
	};

	/** The path the census entry answers right now (its write side when it has one). */
	const entryPath = (entry: (typeof RUNTIME_PATH_CENSUS)[number]): string | null => {
		const check = entry.bootCheck;
		if (typeof check === 'object' && 'path' in check) return check.path();
		return entry.resolve();
	};

	/**
	 * THE OUTCOME (W8b #7 — the leg once re-derived the check's own loop and
	 * compared the census with itself, green by construction, with no floor). Each
	 * keyed census entry's key is aimed OUTSIDE every root and the BOOT CHECK is
	 * asked: the keys it refuses are what it judges, measured — never re-derived.
	 * A judged entry must refuse naming its key; an exempt one must not. A key the
	 * plant cannot move in this process (a constant read at import, or the test
	 * seam outranking it) is reported, and its current path must be among the
	 * judged paths (the only measurement left for it).
	 */
	test('every keyed census entry aimed outside the roots is refused by the boot check — or exempt, and passes', () => {
		const refusedKeys: string[] = [];
		const exemptPassed: string[] = [];
		const unmovable: string[] = [];
		const wrong: string[] = [];
		for (const entry of RUNTIME_PATH_CENSUS) {
			const key = entry.envKey;
			if (key === null) continue;
			const check = entry.bootCheck;
			const exempt = typeof check === 'object' && 'exempt' in check;
			if (exempt) expect(check.exempt.length, `${entry.id}: exemption reason`).toBeGreaterThan(20);
			const planted = `/zz_w8b7_${entry.id}`;
			const previous = process.env[key];
			try {
				process.env[key] = `${planted}/target`;
				const moved = (entryPath(entry) ?? '').startsWith(planted);
				if (!moved) {
					unmovable.push(entry.id);
					const current = entryPath(entry);
					const judged = configuredWritablePaths().map(({ path }) => path);
					if (!exempt && current !== null && current.trim() !== '') {
						const want = check === 'directory' ? resolve(current, '..') : resolve(current);
						if (!judged.includes(want))
							wrong.push(`${entry.id}: unmovable and NOT judged (${want})`);
					}
					continue;
				}
				const refusal = writableRootsRefusal(manifestSparing(planted, entry.id));
				const named = refusal?.includes(key) === true && refusal.includes(planted);
				if (exempt) {
					if (refusal === null) exemptPassed.push(key);
					else wrong.push(`${entry.id}: EXEMPT but the boot refused it`);
				} else if (named) refusedKeys.push(key);
				else wrong.push(`${entry.id}: ${key}=${planted}/target passed the boot`);
			} finally {
				if (previous === undefined) delete process.env[key];
				else process.env[key] = previous;
			}
		}
		expect(wrong, 'census entries the boot check misjudges').toEqual([]);
		// THE FLOOR: the measurement must have measured. Today 16 keys are refused
		// under the suite seam (MEDIA_PATH is outranked by DEDALO_TEST_MEDIA_ROOT,
		// DEDALO_PRIVATE_DIR is a constant read at import).
		expect(refusedKeys.length, `refused: ${refusedKeys.join(', ')}`).toBeGreaterThanOrEqual(15);
		for (const key of [
			'DEDALO_MEDIA_PROCESSES_DIR',
			'DEDALO_DIFFUSION_FILES_ROOT',
			'DEDALO_EXPORT_ARTIFACTS_DIR',
			'DEDALO_TS_STATE_PATH',
			'SERVER_UNIX_SOCKET',
			'DEDALO_BACKUP_DIR',
		])
			expect(refusedKeys, `${key} must be judged by the boot check`).toContain(key);
		// THE PLANTED CONTROL: exempt entries exist and the same probe lets them pass —
		// so a refusal above is the check judging, not the probe refusing everything.
		expect(exemptPassed.length).toBeGreaterThan(0);
		expect(unmovable.length, `unmovable: ${unmovable.join(', ')}`).toBeLessThanOrEqual(2);
	});

	/**
	 * W8b r3 #10 — THE KEY-LESS ENTRIES. The leg above plants a key, so it skips
	 * every entry without one (media_copy_state_dir, the three publication-host
	 * stores): a configuredWritablePaths that dropped them stayed green. A
	 * key-less path cannot be moved, so the manifest moves instead: its roots are
	 * every judged path EXCEPT those covering the entry's own path, and the boot
	 * check is asked. A judged entry must be refused naming its census id and its
	 * path; an exempt one carries a reason and must not be named. Floored.
	 */
	test('every KEY-LESS census entry is judged: roots sparing its path refuse the boot naming it — or exempt (W8b r3 #10)', () => {
		const covers = (root: string, path: string): boolean =>
			path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`);
		const refusalSparing = (
			want: string,
			name: string,
			paths: () => readonly { path: string; label: string }[] = configuredWritablePaths,
		): string | null => {
			const manifestFile = join(SCRATCH, `w8b_r3_10_${name}.json`);
			writeFileSync(
				manifestFile,
				JSON.stringify({
					format: 1,
					instance: 'zzisb',
					stamp: 'abcdef0123456789',
					read_write_paths: configuredWritablePaths()
						.map(({ path }) => path)
						.filter((root) => !covers(root, want)),
					refresh: 'x',
					planned: {},
				}),
			);
			return writableRootsRefusal(
				manifestFile,
				paths as () => ReturnType<typeof configuredWritablePaths>,
			);
		};
		const judged: string[] = [];
		const exempted: string[] = [];
		const wrong: string[] = [];
		let control: { want: string; id: string } | null = null;
		for (const entry of RUNTIME_PATH_CENSUS) {
			if (entry.envKey !== null) continue;
			const check = entry.bootCheck;
			const raw = entryPath(entry);
			if (raw === null || raw.trim() === '') {
				wrong.push(`${entry.id}: a key-less writer that answers no path cannot be judged`);
				continue;
			}
			const want = check === 'directory' ? resolve(raw, '..') : resolve(raw);
			const refusal = refusalSparing(want, entry.id);
			const named = refusal?.includes(entry.id) === true && refusal.includes(want);
			if (typeof check === 'object' && 'exempt' in check) {
				expect(check.exempt.length, `${entry.id}: exemption reason`).toBeGreaterThan(20);
				if (named) wrong.push(`${entry.id}: EXEMPT but the boot refused it`);
				else exempted.push(entry.id);
			} else if (named) {
				judged.push(entry.id);
				control ??= { want, id: entry.id };
			} else wrong.push(`${entry.id}: ${want} uncovered and the boot did not name it`);
		}
		expect(wrong, 'key-less census entries the boot check misjudges').toEqual([]);
		// THE FLOOR: today 4 key-less writers (media_copy_state_dir, publication_hosts_{registry,runtime,secrets}).
		expect(judged.length, `judged: ${judged.join(', ')}`).toBeGreaterThanOrEqual(4);
		// THE PLANTED CONTROL: the same probe over a path list WITHOUT the entry
		// (what a check that skipped key-less entries would judge) does not name it —
		// so a naming above is the check judging, not the probe naming everything.
		expect(control).not.toBeNull();
		if (control !== null) {
			const { want, id } = control;
			const without = refusalSparing(want, `${id}_control`, () =>
				configuredWritablePaths().filter(({ label }) => !label.startsWith(id)),
			);
			expect(without?.includes(id) === true && without.includes(want)).toBe(false);
		}
	});

	test('the file-format publication root and the media process dir are census writers', () => {
		const keys = RUNTIME_PATH_CENSUS.map((entry) => entry.envKey);
		expect(keys).toContain('DEDALO_DIFFUSION_FILES_ROOT');
		expect(keys).toContain('DEDALO_MEDIA_PROCESSES_DIR');
		expect(keys).toContain('DEDALO_EXPORT_ARTIFACTS_DIR');
	});

	for (const [key, planted] of [
		['DEDALO_MEDIA_PROCESSES_DIR', '/var/lib/dedalo_zzisb/processes'],
		['DEDALO_DIFFUSION_FILES_ROOT', '/var/www/zzisb_published'],
		['DEDALO_TS_STATE_PATH', '/var/lib/dedalo_zzisb/ts_state.json'],
	] as const) {
		test(`${key} configured outside every root → the boot is refused, naming it`, () => {
			const previous = process.env[key];
			try {
				process.env[key] = planted;
				const paths = configuredWritablePaths();
				const roots = paths.map(({ path }) => path).filter((path) => !path.startsWith(planted));
				const manifestFile = join(SCRATCH, `rcx186_${key}.json`);
				writeFileSync(
					manifestFile,
					JSON.stringify({
						format: 1,
						instance: 'zzisb',
						stamp: 'abcdef0123456789',
						read_write_paths: roots,
						refresh: 'x',
						planned: {},
					}),
				);
				const refusal = writableRootsRefusal(manifestFile);
				expect(refusal, `${key}=${planted} passed the boot`).not.toBeNull();
				expect(refusal).toContain(`${key} ${planted}`);
				// the control: without the planted key every judged path is under a root
				delete process.env[key];
				expect(
					writableRootsRefusal(
						manifestFile,
						paths.filter((p) => !p.path.startsWith(planted)),
					),
				).toBeNull();
			} finally {
				if (previous === undefined) delete process.env[key];
				else process.env[key] = previous;
			}
		});
	}
});

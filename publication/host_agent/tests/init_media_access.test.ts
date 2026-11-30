/**
 * init/media_access.ts and the accessAs door — can the agent reach a SHARED media root?
 * C6 campaign (Ubuntu 24.04 F5, Debian 13 F8, RHEL 10 F9): the media root sat under a home of
 * mode 0750; the agent could not stat it, init said nothing, the panel said "BLOCKED absent".
 */
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { accessAsArgv } from '../src/exec';
import type { AccessLevel, MediaAccess } from '../src/provision/init/media_access';
import {
	aclCommands,
	aclUnprintable,
	judgeMediaAccess,
	mediaLevels,
	modeAllows,
} from '../src/provision/init/media_access';
import type { PathFacts } from '../src/provision/plan';

const ROOT = '/home/dedalo/dev/dedalo/private/media';
const dir = (uid: number, gid: number, mode: number): PathFacts =>
	({ type: 'dir', uid, gid, mode }) as PathFacts;
/** The campaign's tree: /home 0755 root, /home/dedalo 0750 dedalo (1000), the rest 0755 dedalo. */
function tree(home = 0o750): Map<string, PathFacts> {
	return new Map([
		['/home', dir(0, 0, 0o755)],
		['/home/dedalo', dir(1000, 1000, home)],
		['/home/dedalo/dev', dir(1000, 1000, 0o755)],
		['/home/dedalo/dev/dedalo', dir(1000, 1000, 0o755)],
		['/home/dedalo/dev/dedalo/private', dir(1000, 1000, 0o755)],
		[ROOT, dir(1000, 1000, 0o755)],
		[`${ROOT}/.publication`, dir(1000, 1000, 0o755)],
		[`${ROOT}/.publication/pub`, dir(1000, 1000, 0o750)],
	]);
}
/** The agent: its own uid 902, in the socket group 984 and the host group 985 — never in 1000. */
const AGENT = { uid: 902, gids: [984, 985] };

describe('media_access: what the agent needs of each directory', () => {
	test('the levels: search on every directory above the root, list on the root and the marker directories that exist', () => {
		const paths = tree();
		const levels = mediaLevels(ROOT, (path) => paths.has(path));
		expect(levels.map((level) => `${level.need} ${level.path}`)).toEqual([
			'search /home',
			'search /home/dedalo',
			'search /home/dedalo/dev',
			'search /home/dedalo/dev/dedalo',
			'search /home/dedalo/dev/dedalo/private',
			`list ${ROOT}`,
			`list ${ROOT}/.publication`,
			`list ${ROOT}/.publication/pub`,
		]);
		// A root nothing was published into yet has no marker directory to judge.
		expect(mediaLevels('/srv/media', () => false).map((level) => level.path)).toEqual([
			'/srv',
			'/srv/media',
		]);
	});

	test('the permission bits, for that identity: owner, else group, else others — the first class that matches decides', () => {
		expect(modeAllows(dir(1000, 1000, 0o750), AGENT, 'search')).toBe(false);
		expect(modeAllows(dir(1000, 1000, 0o751), AGENT, 'search')).toBe(true);
		expect(modeAllows(dir(1000, 1000, 0o751), AGENT, 'list')).toBe(false);
		expect(modeAllows(dir(1000, 984, 0o750), AGENT, 'list')).toBe(true);
		// In the group, the group's bits decide — even when others would be allowed.
		expect(modeAllows(dir(1000, 984, 0o705), AGENT, 'search')).toBe(false);
		expect(modeAllows(dir(902, 1000, 0o500), AGENT, 'list')).toBe(true);
		// An account that does not exist yet owns nothing.
		expect(modeAllows(dir(902, 1000, 0o700), { uid: null, gids: [] }, 'search')).toBe(false);
	});

	test('the campaign host: blocked at the 0750 home — the FIRST level, named with its owner and mode', () => {
		const paths = tree();
		const access = judgeMediaAccess(ROOT, AGENT, {
			lstat: (path) => paths.get(path) ?? null,
			asAgent: null,
		});
		expect(access.blocked).toEqual({
			path: '/home/dedalo',
			need: 'search',
			uid: 1000,
			gid: 1000,
			mode: 0o750,
		});
		expect(access.judgedBy).toBe('mode');
		// The narrowest grant: x on the one dark directory above, rx on the one dark marker directory —
		// never a directory that is already open to the agent.
		expect(access.grant.map((level) => level.path)).toEqual([
			'/home/dedalo',
			`${ROOT}/.publication/pub`,
		]);
		expect(aclCommands(access, 'site_agent')).toEqual([
			'setfacl -m u:site_agent:x /home/dedalo',
			`setfacl -m u:site_agent:rx ${ROOT}/.publication/pub`,
		]);
	});

	test("the WEB SERVER's need (C7 S1 F4): passage at EVERY level — the root and the marker directories included, never the right to list", () => {
		const paths = tree();
		const asked: string[] = [];
		const access = judgeMediaAccess(
			ROOT,
			{ uid: 33, gids: [33] },
			{
				lstat: (path) => paths.get(path) ?? null,
				asAgent: (level) => {
					asked.push(`${level.need} ${level.path}`);
					return false;
				},
			},
			'search',
		);
		expect([...new Set(access.levels.map((level) => level.need))]).toEqual(['search']);
		expect(access.blocked).toMatchObject({ path: '/home/dedalo', need: 'search' });
		expect(asked).toEqual(['search /home/dedalo']);
		// One line, x only: no `rx` line is ever printed for the web server.
		expect(aclCommands(access, 'www-data').every((line) => line.startsWith('setfacl -m u:www-data:x '))).toBe(true);
		expect(aclCommands(access, 'www-data')).toHaveLength(1);
		// The agent's own judgement is unchanged by the parameter's default.
		expect(judgeMediaAccess(ROOT, AGENT, { lstat: (path) => paths.get(path) ?? null, asAgent: null }).levels.some((level) => level.need === 'list')).toBe(true);
	});

	test('an ACL the operator added is SEEN (the kernel is asked as the agent): init never keeps asking for what is granted', () => {
		const paths = tree();
		const asked: AccessLevel[] = [];
		const granted = judgeMediaAccess(ROOT, AGENT, {
			lstat: (path) => paths.get(path) ?? null,
			asAgent: (level) => (asked.push(level), true),
		});
		expect(granted.blocked).toBeNull();
		expect(granted.judgedBy).toBe('kernel');
		// Asked only where the bits said no: the home, and the 0750 pub directory.
		expect(asked.map((level) => level.path)).toEqual(['/home/dedalo', `${ROOT}/.publication/pub`]);
		expect(aclCommands(granted, 'site_agent')).toEqual([]);
		// The kernel says no at the marker directory: that is the finding, and only it is named.
		const partly = judgeMediaAccess(ROOT, AGENT, {
			lstat: (path) => paths.get(path) ?? null,
			asAgent: (level) => level.path === '/home/dedalo',
		});
		expect(partly.blocked?.path).toBe(`${ROOT}/.publication/pub`);
		expect(aclCommands(partly, 'site_agent')).toEqual([
			`setfacl -m u:site_agent:rx ${ROOT}/.publication/pub`,
		]);
	});

	test('everything open by its bits: right, the kernel never asked; a root that does not exist: nothing judged', () => {
		const paths = tree(0o755);
		paths.set(`${ROOT}/.publication/pub`, dir(1000, 1000, 0o755));
		let asked = 0;
		const ports = {
			lstat: (path: string) => paths.get(path) ?? null,
			asAgent: () => (asked++, true),
		};
		expect(judgeMediaAccess(ROOT, AGENT, ports)).toMatchObject({ blocked: null, judgedBy: 'mode' });
		expect(asked).toBe(0);
		expect(judgeMediaAccess('/mnt/missing', AGENT, ports)).toMatchObject({
			levels: [],
			blocked: null,
		});
	});
});

describe('the accessAs door: read-only, every value judged first', () => {
	const request = {
		user: 'site_agent',
		group: 'ded_pubagent',
		groups: ['dedalo_pubhost', 'site_v2'],
		path: ROOT,
		need: 'list' as const,
	};

	test('the argv: runuser as that whole identity, then a program that DOES the lookup (and the read) — never a permission question', () => {
		expect(accessAsArgv(request)).toEqual([
			'/usr/sbin/runuser',
			'-u',
			'site_agent',
			'-g',
			'ded_pubagent',
			'-G',
			'dedalo_pubhost',
			'-G',
			'site_v2',
			'--',
			'/usr/bin/find',
			`${ROOT}/.`,
			'-mindepth',
			'1',
			'-maxdepth',
			'1',
			'-print',
			'-quit',
		]);
		expect(accessAsArgv({ ...request, groups: [], need: 'search' }).slice(-4)).toEqual([
			'--',
			'/usr/bin/test',
			'-e',
			`${ROOT}/.`,
		]);
	});

	/*
	 * C8 campaign S3 F1 (Ubuntu 26.04): uutils' `test -x`/`-r` answer from the permission bits and the
	 * real uid/gid — an access list never counted, and init asked for the setfacl lines forever. The
	 * door's tail is RUN here, as this account, on real directories: its answer must be the kernel's
	 * (the lookup through the directory, the read of it), whatever the bits a reader would see.
	 */
	// Skipped (never early-returned) as root: root passes every mode bit, nothing to tell apart —
	// the runner reports the leg as not run instead of a silent pass (pubhost review2 #2/#5).
	test.skipIf(process.getuid?.() === 0)(
		"the door's programs answer what the KERNEL allows this account (run here, without runuser) — skipped as root: root passes every mode bit, nothing to tell apart",
		() => {
		const base = mkdtempSync(join(tmpdir(), 'dd_access_'));
		const open = join(base, 'open');
		const searchOnly = join(base, 'search_only');
		const closed = join(base, 'closed');
		try {
			for (const [path, mode] of [[open, 0o700], [searchOnly, 0o100], [closed, 0o000]] as const) {
				mkdirSync(path);
				chmodSync(path, mode);
			}
			const answers = (path: string, need: 'search' | 'list') => {
				const argv = accessAsArgv({ user: 'u', group: 'g', groups: [], path, need });
				const [program = '', ...rest] = argv.slice(argv.indexOf('--') + 1);
				// macOS keeps both programs in /bin (the door's /usr/bin is Linux's merged /usr).
				const here = existsSync(program) ? program : join('/bin', basename(program));
				return Bun.spawnSync([here, ...rest], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0;
			};
			expect([answers(open, 'search'), answers(open, 'list')]).toEqual([true, true]);
			expect([answers(searchOnly, 'search'), answers(searchOnly, 'list')]).toEqual([true, false]);
			expect([answers(closed, 'search'), answers(closed, 'list')]).toEqual([false, false]);
		} finally {
			for (const path of [open, searchOnly, closed]) chmodSync(path, 0o700);
			rmSync(base, { recursive: true, force: true });
		}
	},
	);

	/*
	 * Pubhost review2 #3: the list probe is BOUNDED. It runs per identity, per level, on every
	 * observe — and `.publication/pub` holds one marker per published record (hundreds of thousands
	 * on a large install). `ls -A` read, sorted and piped EVERY entry to learn one bit. The door's
	 * tail is run here on a directory of many entries: it must answer yes and print at most one line.
	 */
	test("the list probe's work and output are bounded, whatever the directory holds (run here)", () => {
		const base = mkdtempSync(join(tmpdir(), 'dd_access_many_'));
		try {
			for (let i = 0; i < 2000; i++) writeFileSync(join(base, `m${i}`), '');
			const argv = accessAsArgv({ user: 'u', group: 'g', groups: [], path: base, need: 'list' });
			const [program = '', ...rest] = argv.slice(argv.indexOf('--') + 1);
			const here = existsSync(program) ? program : join('/bin', basename(program));
			const run = Bun.spawnSync([here, ...rest], { stdout: 'pipe', stderr: 'ignore' });
			expect(run.exitCode).toBe(0);
			const lines = run.stdout.toString().split('\n').filter(Boolean);
			expect(lines.length).toBeLessThanOrEqual(1);
			// The empty directory a fresh marker store is: readable, so yes — nothing to print.
			const empty = join(base, 'empty');
			mkdirSync(empty);
			const argvEmpty = accessAsArgv({ user: 'u', group: 'g', groups: [], path: empty, need: 'list' });
			const tail = argvEmpty.slice(argvEmpty.indexOf('--') + 1);
			const prog = existsSync(tail[0] ?? '') ? (tail[0] ?? '') : join('/bin', basename(tail[0] ?? ''));
			expect(Bun.spawnSync([prog, ...tail.slice(1)], { stdout: 'ignore', stderr: 'ignore' }).exitCode).toBe(0);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test('a name or a path outside its grammar is refused before anything is spawned', () => {
		for (const bad of [
			{ ...request, user: 'site_agent -c id' },
			{ ...request, group: '../x' },
			{ ...request, groups: ['ok', 'a b'] },
			{ ...request, path: 'relative/media' },
			{ ...request, path: '/srv/../etc' },
			{ ...request, need: 'write' as never },
			{ ...request, groups: 'dedalo' as never },
		]) {
			expect(() => accessAsArgv(bad), JSON.stringify(bad)).toThrow(/^exec: /);
		}
	});
});

describe('a level the kernel cannot be asked about is reported, never thrown (review 2c8d3d9bb9 F3)', () => {
	const SPACED = '/home/ded museo/Médiathèque';
	function spacedTree(): Map<string, PathFacts> {
		return new Map([
			['/home', dir(0, 0, 0o755)],
			['/home/ded museo', dir(1000, 1000, 0o750)],
			[SPACED, dir(1000, 1000, 0o750)],
		]);
	}
	/** The real door's own judgement, as observe.ts wraps it. */
	const door = (level: AccessLevel) => {
		try {
			accessAsArgv({
				user: 'site_agent',
				group: 'g',
				groups: [],
				path: level.path,
				need: level.need,
			});
			return false;
		} catch (error) {
			return { unaskable: (error as Error).message };
		}
	};

	test('the real door refuses such a path by throwing — the judge turns it into "not judged", naming the level', () => {
		expect(() => door({ path: '/home/ok', need: 'search' })).not.toThrow();
		expect(door({ path: '/home/ded museo', need: 'search' })).toMatchObject({
			unaskable: expect.stringMatching(/not a clean absolute path/),
		});
		const paths = spacedTree();
		const access = judgeMediaAccess(SPACED, AGENT, {
			lstat: (path) => paths.get(path) ?? null,
			asAgent: door,
		});
		expect(access.blocked).toBeNull();
		expect(access.unjudged).toMatchObject({
			path: '/home/ded museo',
			need: 'search',
			uid: 1000,
			gid: 1000,
			mode: 0o750,
		});
		expect(access.unjudged?.why).toMatch(/not a clean absolute path/);
		// It and the dark level below it are what a grant settles.
		expect(access.grant.map((level) => level.path)).toEqual(['/home/ded museo', SPACED]);
	});

	test('a level the bits open is never asked: an unaskable name above an open directory changes nothing', () => {
		const paths = spacedTree();
		paths.set('/home/ded museo', dir(1000, 1000, 0o755));
		paths.set(SPACED, dir(1000, 1000, 0o755));
		const access = judgeMediaAccess(SPACED, AGENT, {
			lstat: (path) => paths.get(path) ?? null,
			asAgent: door,
		});
		expect([access.blocked, access.unjudged ?? null, access.judgedBy]).toEqual([
			null,
			null,
			'mode',
		]);
	});
});

describe('the ACL lines are ONE shell word per path (review 2c8d3d9bb9 F3)', () => {
	const NASTY = [
		'/srv/my media',
		"/srv/it's here",
		'/srv/$HOME; touch pwned',
		'/srv/a"b`id`',
		'/srv/plain',
	];
	const access = (paths: string[], need: 'search' | 'list'): MediaAccess => ({
		root: '/srv/x',
		levels: [],
		blocked: null,
		judgedBy: 'mode',
		grant: paths.map((path) => ({ path, need })),
	});

	test('run by sh, each path reaches setfacl as exactly one argument, byte for byte — nothing else runs', () => {
		const scratch = mkdtempSync(join(tmpdir(), 'dedalo_acl_words_'));
		try {
			// A setfacl that writes its arguments, one per line, NUL-free names only.
			writeFileSync(
				join(scratch, 'setfacl'),
				'#!/bin/sh\nfor a in "$@"; do printf \'%s\\n\' "$a"; done >> "$OUT"\n',
			);
			chmodSync(join(scratch, 'setfacl'), 0o755);
			for (const need of ['search', 'list'] as const) {
				const out = join(scratch, `args_${need}`);
				const [command] = aclCommands(access(NASTY, need), 'site_agent');
				const child = Bun.spawnSync(['sh', '-c', command as string], {
					cwd: scratch,
					env: { PATH: `${scratch}:/usr/bin:/bin`, OUT: out, HOME: '/nonexistent-home' },
					stdout: 'pipe',
					stderr: 'pipe',
				});
				expect(child.exitCode).toBe(0);
				expect(readFileSync(out, 'utf8').split('\n').slice(0, -1)).toEqual([
					'-m',
					`u:site_agent:${need === 'search' ? 'x' : 'rx'}`,
					...NASTY,
				]);
			}
			expect(readdirSync(scratch).sort()).toEqual(['args_list', 'args_search', 'setfacl']);
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	test('a plain path is printed as it is; one holding a control character is in no command, and named', () => {
		expect(aclCommands(access(['/home/dedalo'], 'search'), 'a')).toEqual([
			'setfacl -m u:a:x /home/dedalo',
		]);
		const odd = access(['/srv/a\nrm -rf x', '/srv/ok'], 'list');
		expect(aclCommands(odd, 'a')).toEqual(['setfacl -m u:a:rx /srv/ok']);
		expect(aclUnprintable(odd)).toEqual(['/srv/a\nrm -rf x']);
	});
});

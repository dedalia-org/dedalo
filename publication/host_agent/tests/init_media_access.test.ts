/**
 * init/media_access.ts and the accessAs door — can the agent reach a SHARED media root?
 * C6 campaign (Ubuntu 24.04 F5, Debian 13 F8, RHEL 10 F9): the media root sat under a home of
 * mode 0750; the agent could not stat it, init said nothing, the panel said "BLOCKED absent".
 */
import { describe, expect, test } from 'bun:test';
import { accessAsArgv } from '../src/exec';
import type { AccessLevel } from '../src/provision/init/media_access';
import {
	aclCommands,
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

	test('the argv: runuser as that whole identity, then coreutils test — nothing else', () => {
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
			'/usr/bin/test',
			'-r',
			ROOT,
			'-a',
			'-x',
			ROOT,
		]);
		expect(accessAsArgv({ ...request, groups: [], need: 'search' }).slice(-4)).toEqual([
			'--',
			'/usr/bin/test',
			'-x',
			ROOT,
		]);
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

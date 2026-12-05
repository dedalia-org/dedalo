/**
 * engine_group.ts — WHY A ONE-MACHINE AGENT READS "UNREACHABLE" RIGHT AFTER ITS INSTALL.
 * C6 campaign (Ubuntu 24.04 F2): init added the Dédalo account to the group of the agent's
 * socket; `bun run dev` was restarted from the same tmux shell; the process kept its old
 * groups; the panel said `publication_host.unreachable` and nothing else. The engine now reads
 * its own groups against the group of the socket's directory and says the cause and the fix.
 *
 * HERMETIC: the three reads are injected; one widget round with the widget's own deps.
 */
import { describe, expect, test } from 'bun:test';
import {
	type EngineGroupPorts,
	engineGroupGap,
	engineGroupSentence,
	groupIsTheWayIn,
	groupNameOf,
	processGids,
} from '../../src/core/publication_host/engine_group.ts';
import {
	buildHostChecks,
	type StatusOutcome,
} from '../../src/core/publication_host/host_status.ts';

const SOCKET = '/run/dedalo_publication_host/site_a/agent.sock';
/** /proc/self/status of the campaign's `bun run dev`: uid 1000, gid 1000, groups 27 100 1000 — no 984. */
const STATUS_OLD =
	'Name:\tbun\nUid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\nFDSize:\t64\nGroups:\t27 100 1000 \nNStgid:\t4242\n';
const STATUS_NEW = STATUS_OLD.replace('27 100 1000 ', '27 100 984 1000 ');
const GROUP_FILE = 'root:x:0:\nsudo:x:27:dedalo\ndedalo:x:1000:\ndedalo_pubagent:x:984:dedalo\n';

function ports(
	over: Partial<{
		status: string | null;
		dir: { uid: number; gid: number; mode: number } | null;
		euid: number | null;
		group: string | null;
	}> = {},
): EngineGroupPorts & { read: string[] } {
	const read: string[] = [];
	const state = {
		status: STATUS_OLD,
		dir: { uid: 901, gid: 984, mode: 0o750 },
		euid: 1000,
		group: GROUP_FILE,
		...over,
	};
	return {
		read,
		dirFacts: async (path) => {
			read.push(`dir ${path}`);
			return state.dir;
		},
		readText: async (path) => {
			read.push(path);
			return path === '/proc/self/status'
				? state.status
				: path === '/etc/group'
					? state.group
					: null;
		},
		euid: () => state.euid,
	};
}

describe('engine_group: the groups THIS process holds against the group of the socket', () => {
	test('the gids of a running process: its effective gid and its supplementary groups', () => {
		expect(processGids(STATUS_OLD)).toEqual([1000, 27, 100]);
		expect(processGids(STATUS_NEW)).toContain(984);
		expect(processGids('Gid:\t5\t7\t7\t7\nGroups:\t\n')).toEqual([7]);
		expect(processGids('not a status file')).toBeNull();
		expect(groupNameOf(GROUP_FILE, 984)).toBe('dedalo_pubagent');
		expect(groupNameOf(GROUP_FILE, 4242)).toBeNull();
		expect(groupNameOf(null, 984)).toBeNull();
	});

	test('C6: started before its account joined the group — the gap is found, by the socket directory, and named', async () => {
		const p = ports();
		expect(await engineGroupGap(SOCKET, p)).toEqual({ gid: 984, name: 'dedalo_pubagent' });
		// The DIRECTORY is read (the socket inside it cannot even be stat'ed without the group).
		expect(p.read[0]).toBe('dir /run/dedalo_publication_host/site_a');
		expect(engineGroupSentence({ gid: 984, name: 'dedalo_pubagent' })).toBe(
			"this running Dédalo is not in the group dedalo_pubagent (gid 984) that may open the agent's socket: it was started before its account joined that group. Restart Dédalo from its service, or from a NEW login (a shell or tmux session opened earlier keeps the old groups)",
		);
		expect(engineGroupSentence({ gid: 984, name: null })).toContain(
			'the group gid 984 that may open',
		);
	});

	test('no gap is claimed when it is not the cause: the process holds the group, owns the directory, is root, or nothing can be read', async () => {
		expect(await engineGroupGap(SOCKET, ports({ status: STATUS_NEW }))).toBeNull();
		expect(
			await engineGroupGap(SOCKET, ports({ dir: { uid: 1000, gid: 984, mode: 0o750 } })),
		).toBeNull();
		expect(await engineGroupGap(SOCKET, ports({ euid: 0 }))).toBeNull();
		expect(await engineGroupGap(SOCKET, ports({ dir: null }))).toBeNull(); // no agent installed: another cause
		expect(await engineGroupGap(SOCKET, ports({ status: null }))).toBeNull(); // no /proc (not Linux)
		expect(await engineGroupGap(SOCKET, ports({ euid: null }))).toBeNull();
		// The group is not in /etc/group (LDAP): still found, named by its gid.
		expect(await engineGroupGap(SOCKET, ports({ group: null }))).toEqual({ gid: 984, name: null });
	});
});

// Review 2c8d3d9bb9 F7: the group was blamed without reading the directory's mode. A stopped
// agent's socket directory left 0755 root:root gave "this running Dédalo is not in the group root
// (gid 0)… Restart Dédalo" — a false cause, and a restart that fixes nothing.
describe("the group is the cause only where the directory's mode makes it the way in", () => {
	const gapAt = (dir: { uid: number; gid: number; mode: number }) =>
		engineGroupGap(SOCKET, ports({ dir }));

	test('the measured false cause: a 0755 directory, the agent stopped — nothing is said of a group', async () => {
		expect(await gapAt({ uid: 0, gid: 0, mode: 0o755 })).toBeNull();
		expect(await gapAt({ uid: 901, gid: 984, mode: 0o755 })).toBeNull();
	});

	test("every mode: stated only when the group may enter, others may not, and the group is not root's", async () => {
		const cases: [number, number, boolean][] = [
			// mode, gid, a group gap is the cause
			[0o750, 984, true], // init's own layout (RuntimeDirectoryMode=0750)
			[0o710, 984, true], // search without list: still the group's door
			[0o770, 984, true],
			[0o2750, 984, true], // setgid changes nothing here
			[0o755, 984, false], // others enter: the group is not needed
			[0o751, 984, false], // others may search: enough to open the socket
			[0o711, 984, false],
			[0o700, 984, false], // nobody but the owner: no group would help
			[0o740, 984, false], // the group may list but not enter: membership would not help
			[0o705, 984, false],
			[0o750, 0, false], // root's group: no Dédalo is meant to join it
			[0o770, 0, false],
		];
		for (const [mode, gid, stated] of cases) {
			const label = `0${mode.toString(8)} gid ${gid}`;
			expect(groupIsTheWayIn({ mode, gid }), label).toBe(stated);
			expect((await gapAt({ uid: 901, gid, mode })) !== null, label).toBe(stated);
		}
	});

	test('where the group IS the way in, holding it still means no gap (the mode never invents one)', async () => {
		expect(
			await engineGroupGap(
				SOCKET,
				ports({ status: STATUS_NEW, dir: { uid: 901, gid: 984, mode: 0o750 } }),
			),
		).toBeNull();
	});
});

describe('the panel row: Reachable says the cause and the fix, not only a code', () => {
	const reachable = (status: StatusOutcome) =>
		buildHostChecks({
			record: {
				name: 'site_a',
				instance: 'site_a',
				fingerprint: 'a'.repeat(64),
				address: { kind: 'unix', socket: SOCKET },
				public_url: 'https://www.museum.test',
				qualities: null,
				probe: { published: null, unpublished: null },
				paired_at: '2026-11-30T00:00:00.000Z',
			},
			secrets: { ok: true, token_present: true, bundle_present: false, refused: null } as never,
			status,
			expected: null,
			engineVersion: '7.0.0',
			bunPin: null,
			runtime: null,
		} as never).find((check) => check.id === 'reachable');

	test("with the engine's finding the detail carries it after the code; without one it is the code alone", () => {
		const cause = engineGroupSentence({ gid: 984, name: 'dedalo_pubagent' });
		expect(reachable({ ok: false, code: 'publication_host.unreachable', cause })).toEqual({
			id: 'reachable',
			state: 'blocked',
			detail: `publication_host.unreachable: ${cause}`,
		});
		expect(reachable({ ok: false, code: 'publication_host.unreachable' })).toEqual({
			id: 'reachable',
			state: 'blocked',
			detail: 'publication_host.unreachable',
		});
	});
});

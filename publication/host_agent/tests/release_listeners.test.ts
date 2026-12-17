/**
 * releases/listeners.ts + exec.ts v2SocketOwnership (RCY-104, RCZ-295; owner ruling 2026-12-16,
 * RCZ-049) — who answered on v2's unix socket. A 200 proves only that SOMETHING answered; the
 * verdict proves it was a process running as the unit's uid: the socket inode is that uid's (bind(2)
 * creates it with the caller's uid) and every directory on its path is writable by nobody but root
 * and that uid, so no other account can have put an entry there.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config';
import { createExec, type Spawner, socketChain } from '../src/exec';
import { type PathEntry, socketOwnershipProblem } from '../src/releases/listeners';

const UNIT = 'dedalo-publication-v2-x';
const OWN = 990;
const dir = (path: string, uid: number, mode: number): PathEntry => ({
	path,
	kind: 'dir',
	uid,
	mode,
});
const sock = (uid: number): PathEntry => ({
	path: '/run/dedalo_publication_v2/x/live/v2.sock',
	kind: 'socket',
	uid,
	mode: 0o140660,
});
/** The production shape: the unit's runtime dir 0710, then root's parents 0755 up to /. */
const chain = (overrides: Partial<Record<number, PathEntry>> = {}): PathEntry[] =>
	[
		dir('/run/dedalo_publication_v2/x/live', OWN, 0o40710),
		dir('/run/dedalo_publication_v2/x', 0, 0o40755),
		dir('/run/dedalo_publication_v2', 0, 0o40755),
		dir('/run', 0, 0o40755),
		dir('/', 0, 0o40755),
	].map((entry, index) => overrides[index] ?? entry);

describe('socketOwnershipProblem (pure)', () => {
	test('the unit-owned socket in a directory only the unit and root can write: proved', () => {
		expect(
			socketOwnershipProblem(UNIT, { unitUid: OWN, socket: sock(OWN), chain: chain() }),
		).toBeNull();
	});

	test('an unresolved unit uid, a missing socket or a non-socket prove nothing', () => {
		expect(
			socketOwnershipProblem(UNIT, { unitUid: null, socket: sock(OWN), chain: chain() }),
		).toContain('could not be resolved');
		const absent: PathEntry = { ...sock(OWN), kind: 'absent' };
		expect(
			socketOwnershipProblem(UNIT, { unitUid: OWN, socket: absent, chain: chain() }),
		).toContain('is not a socket');
		const file: PathEntry = { ...sock(OWN), kind: 'other' };
		expect(socketOwnershipProblem(UNIT, { unitUid: OWN, socket: file, chain: chain() })).toContain(
			'is not a socket',
		);
	});

	test("a socket bound by another uid is another process's answer", () => {
		expect(socketOwnershipProblem(UNIT, { unitUid: OWN, socket: sock(4242), chain: chain() })).toBe(
			`${sock(4242).path} was bound by uid 4242, not by ${UNIT} (uid ${OWN}) — another process answered in its place`,
		);
	});

	test('a directory another account could write (or a symlink) voids the proof', () => {
		const groupWritable = chain({ 0: dir('/run/dedalo_publication_v2/x/live', OWN, 0o40770) });
		expect(
			socketOwnershipProblem(UNIT, { unitUid: OWN, socket: sock(OWN), chain: groupWritable }),
		).toContain('writable by others');
		const foreignParent = chain({ 1: dir('/run/dedalo_publication_v2/x', 4242, 0o40755) });
		expect(
			socketOwnershipProblem(UNIT, { unitUid: OWN, socket: sock(OWN), chain: foreignParent }),
		).toContain('owned by uid 4242');
		const linked = chain({
			2: { path: '/run/dedalo_publication_v2', kind: 'other', uid: 0, mode: 0o120777 },
		});
		expect(
			socketOwnershipProblem(UNIT, { unitUid: OWN, socket: sock(OWN), chain: linked }),
		).toContain('not a directory');
		expect(socketOwnershipProblem(UNIT, { unitUid: OWN, socket: sock(OWN), chain: [] })).toContain(
			'no directory of the path was read',
		);
	});

	test('a sticky world-writable ancestor (/tmp) cannot have its root- or unit-owned child replaced: accepted', () => {
		const sticky = chain({ 3: dir('/run', 0, 0o41777) });
		expect(
			socketOwnershipProblem(UNIT, { unitUid: OWN, socket: sock(OWN), chain: sticky }),
		).toBeNull();
	});
});

const dirs: string[] = [];
afterEach(() => {
	for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('exec.v2SocketOwnership reads the facts (real filesystem)', () => {
	test('socketChain lstats the socket and every directory up to /, never following a symlink', () => {
		const root = mkdtempSync(join(tmpdir(), 'v2o-'));
		dirs.push(root);
		const live = join(root, 'x', 'live');
		mkdirSync(live, { recursive: true });
		chmodSync(live, 0o710);
		const server = Bun.serve({ unix: join(live, 'v2.sock'), fetch: () => new Response('') });
		try {
			const facts = socketChain(join(live, 'v2.sock'));
			expect(facts.socket.kind).toBe('socket');
			expect(facts.socket.uid).toBe(process.getuid?.() ?? -1);
			expect(facts.chain[0]).toEqual({
				path: live,
				kind: 'dir',
				uid: process.getuid?.() ?? -1,
				mode: expect.any(Number),
			});
			expect(facts.chain.at(-1)?.path).toBe('/');
		} finally {
			server.stop(true);
		}
		const link = join(root, 'link');
		symlinkSync(live, link);
		expect(socketChain(join(link, 'v2.sock')).chain[0]?.kind).toBe('other');
		expect(socketChain(join(live, 'gone.sock')).socket.kind).toBe('absent');
	});

	test('only V2_UNIT and its four slots are asked about, each at its own derived socket', async () => {
		const asked: string[][] = [];
		const spawner: Spawner = {
			run: async (argv) => {
				asked.push([...argv]);
				return { code: 0, stdout: argv[0] === '/usr/bin/id' ? '990\n' : 'v2user\n', stderr: '' };
			},
		};
		const x = createExec(
			{ ...config, V2_UNIT: UNIT, V2_SOCKET: '/run/dedalo_publication_v2/x/live/v2.sock' },
			spawner,
		);
		const live = await x.v2SocketOwnership(UNIT);
		expect([live.unitUid, live.socket.path]).toEqual([
			990,
			'/run/dedalo_publication_v2/x/live/v2.sock',
		]);
		const slot = await x.v2SocketOwnership(`${UNIT}-scratch@3.service`);
		expect(slot.socket.path).toBe('/run/dedalo_publication_v2/x/scratch3/v2.sock');
		for (const bad of [
			`${UNIT}-scratch@4.service`,
			`${UNIT}-scratch@3101.service`,
			'other-v2.service',
		]) {
			await expect(x.v2SocketOwnership(bad)).rejects.toThrow('not this instance');
		}
	});
});

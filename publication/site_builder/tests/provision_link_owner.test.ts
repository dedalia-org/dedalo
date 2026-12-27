/** RC1 VM R1: root's `chown` never follows a link. Ubuntu 26.04's first one did, for a link to a directory. */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	chmodSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { hostIo } from '../src/provision/apply';
import { linkOwnerCommand, withLinkOwnerCommand } from '../src/provision/link_owner';
import { ownershipArgvs } from '../src/provision/plan';
import { restoredOwnershipArgvs } from '../src/provision/restored_trees';
import { SCRATCH_ROOT } from './fixtures/instance';

const SCRATCH = join(SCRATCH_ROOT, 'link-owner');
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

const GNU = { link: 65534, target: 0 };
const FOLLOWS = { link: 0, target: 65534 };
const BOTH = { link: 65534, target: 65534 };

describe('the command root changes an owner with is proved, not assumed', () => {
	test('a right chown is used as it is', () => {
		expect(linkOwnerCommand(() => GNU)).toBe('chown');
	});

	test.each([
		['follows the link', FOLLOWS],
		['changes both', BOTH],
		['fails', null],
	])('one that %s is passed over for the GNU command beside it', (_what, after) => {
		expect(linkOwnerCommand((command) => (command === 'gnuchown' ? GNU : after))).toBe('gnuchown');
	});

	test('a host with no right one is refused, with what to update', () => {
		expect(() => linkOwnerCommand((command) => (command === 'chown' ? FOLLOWS : null))).toThrow(
			/follows the link.*--only-upgrade rust-coreutils/s,
		);
	});
});

describe('every walk that re-owns a tree runs the proved command', () => {
	const owners = { user: 'svc', identity: 'agent', group: 'site' };
	const from = { uid: 7, moved: true, groupMoved: true };
	const walks = [
		...ownershipArgvs('earlier', 'agent'),
		...restoredOwnershipArgvs({ root: '/w', kind: 'workspace', slug: 'one' }, from, owners),
		...restoredOwnershipArgvs({ root: '/r', kind: 'releases', slug: 'one' }, from, owners),
	];

	test('no walk keeps the bare name, and nothing else in it changes', () => {
		expect(walks.length).toBeGreaterThan(5);
		for (const walk of walks) {
			const run = withLinkOwnerCommand(walk, () => 'proved');
			expect(run).not.toContain('chown');
			expect(run.map((word) => (word === 'proved' ? 'chown' : word))).toEqual(walk);
			expect(run).toContain('proved');
		}
	});

	test('a command that is not chown asks for no proof, a file of that name included', () => {
		const argv = ['find', '.', '-name', 'chown', '-exec', 'chmod', 'g+w', '{}', '+'];
		const never = () => {
			throw new Error('asked');
		};
		expect(withLinkOwnerCommand(argv, never)).toBe(argv);
	});
});

describe('the host door', () => {
	const workspace = join(SCRATCH, 'workspace');
	mkdirSync(join(workspace, 'inner'), { recursive: true });
	symlinkSync('inner', join(workspace, 'inner', 'link'));
	const log = join(SCRATCH, 'ran');
	const recorder = join(SCRATCH, 'recorder');
	writeFileSync(recorder, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n`);
	chmodSync(recorder, 0o755);
	const ran = () => readFileSync(log, 'utf8');

	test('the served link and the walk both run what was proved, proved once', () => {
		let proofs = 0;
		const io = hostIo({}, () => {
			proofs += 1;
			return recorder;
		});
		io.chown(join(workspace, 'inner', 'link'), 'svc', 'site');
		expect(ran()).toBe('-h svc:site ./link\n');
		const me = String(process.getuid?.());
		for (const argv of ownershipArgvs(me, 'agent')) expect(io.exec(argv, workspace).code).toBe(0);
		expect(ran()).toMatch(/-h agent .*inner/s);
		expect(proofs).toBe(1);
	});

	test('with no right command the walk does not start, and says why', () => {
		const io = hostIo({}, () => linkOwnerCommand(() => FOLLOWS));
		const refused = io.exec(ownershipArgvs('earlier', 'agent')[0] ?? [], workspace);
		expect(refused).toMatchObject({
			code: 126,
			stderr: expect.stringContaining('follows the link'),
		});
		expect(() => io.chown(join(workspace, 'inner', 'link'), 'svc', 'site')).toThrow(
			/follows the link/,
		);
	});

	test('no other module of the provisioner starts chown by itself', () => {
		const folder = join(import.meta.dir, '..', 'src', 'provision');
		const starters = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(
			(file) =>
				file.endsWith('.ts') &&
				/spawn(Sync)?\(\s*\[?['"`]ch(own|grp)/.test(readFileSync(join(folder, file), 'utf8')),
		);
		expect(starters).toEqual([]);
	});
});

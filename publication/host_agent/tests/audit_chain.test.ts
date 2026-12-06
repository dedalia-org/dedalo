/**
 * THE AUDIT ROTATION DRILL (owner ruling 2026-12-06 #5): a REAL rotation on a scratch audit
 * directory — the real writer (audit.ts), real files, real gzip, real sha256, a second process
 * appending while the swap runs — then the chain verified, then every tamper red. Only the
 * attribute calls (chattr: root's) are recorded instead of run, and their order is asserted.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
	appendFileSync,
	chmodSync,
	closeSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	truncateSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { audit, readAudit } from '../src/audit';
import {
	addMonths,
	CHAIN_HEAD,
	type ChainIo,
	NEXT_NAME,
	ROTATE_BYTES,
	rotateAudit,
	rotationDue,
	SEALING_NAME,
	SEGMENT_DIR,
	segmentName,
	sha256,
	startLine,
	tombstoneName,
	verifyChain,
} from '../src/audit_chain';
import { trailContact } from '../src/provision/init/pair';

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) {
		for (const name of existsSync(join(dir, SEGMENT_DIR))
			? readdirSync(join(dir, SEGMENT_DIR))
			: [])
			chmodSync(join(dir, SEGMENT_DIR, name), 0o600);
		rmSync(dir, { recursive: true, force: true });
	}
});

function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), 'zz-audit-chain-'));
	dirs.push(dir);
	writeFileSync(join(dir, 'audit.jsonl'), '', { mode: 0o600 });
	return dir;
}

function drillIo(clock: { now: Date }): ChainIo & { calls: string[] } {
	const calls: string[] = [];
	return {
		calls,
		attr: {
			appendOnly: (path, on) =>
				calls.push(`${on ? '+a' : '-a'} ${path.split('/').slice(-2).join('/')}`),
			immutable: (path, on) =>
				calls.push(`${on ? '+i' : '-i'} ${path.split('/').slice(-2).join('/')}`),
		},
		now: () => clock.now,
		settle: () => Bun.sleepSync(20),
		say: () => {},
	};
}

const live = (dir: string): string => join(dir, 'audit.jsonl');
const entry = (action: string) => ({
	actor: 'drill',
	action: action as 'release.install',
	outcome: 'ok' as const,
});

function sealed(dir: string, seq: number): { header: Record<string, unknown>; body: string } {
	const text = gunzipSync(readFileSync(join(dir, SEGMENT_DIR, segmentName(seq)))).toString('utf8');
	const cut = text.indexOf('\n');
	return { header: JSON.parse(text.slice(0, cut)), body: text.slice(cut + 1) };
}

describe('audit rotation — the real drill', () => {
	test('not due: an empty or young trail is left alone', async () => {
		const dir = scratch();
		const clock = { now: new Date() };
		expect(rotateAudit(dir, drillIo(clock))).toBeNull();
		await audit(entry('release.install'), live(dir));
		const io = drillIo(clock);
		expect(rotateAudit(dir, io)).toBeNull();
		expect(io.calls).toEqual([]);
		expect(existsSync(join(dir, SEGMENT_DIR))).toBe(false);
	});

	test('64 MiB is due whatever the age; a calendar month is due whatever the size', () => {
		const dir = scratch();
		const now = new Date('2026-12-06T10:00:00Z');
		truncateSync(live(dir), ROTATE_BYTES - 1);
		expect(rotationDue(live(dir), now)).toBeNull(); // a NUL first line: the mtime, today
		truncateSync(live(dir), ROTATE_BYTES);
		expect(rotationDue(live(dir), now)).toMatch(/≥ 67108864/);
		writeFileSync(live(dir), `${JSON.stringify({ ts: '2026-11-06T10:00:01Z', action: 'x' })}\n`);
		expect(rotationDue(live(dir), now)).toBeNull();
		writeFileSync(live(dir), `${JSON.stringify({ ts: '2026-11-06T10:00:00Z', action: 'x' })}\n`);
		expect(rotationDue(live(dir), now)).toMatch(/a month or more ago/);
		// a START line alone is no entry: an idle host seals no empty segment
		writeFileSync(live(dir), startLine(2, new Date('2026-10-31T00:00:00Z'), segmentName(1)));
		expect(rotationDue(live(dir), new Date('2027-06-30T00:00:00Z'))).toBeNull();
		// the START line dates the segment; 31 Oct + a month is 30 Nov (clamped), not 1 Dec
		appendFileSync(live(dir), `${JSON.stringify({ ts: '2026-11-29T00:00:00Z', action: 'x' })}\n`);
		expect(rotationDue(live(dir), new Date('2026-11-29T23:59:59Z'))).toBeNull();
		expect(rotationDue(live(dir), new Date('2026-11-30T00:00:00Z'))).toMatch(/a month or more ago/);
	});

	test('a rotation seals the exact bytes, chains the next, never leaves the path empty, and verifies', async () => {
		const dir = scratch();
		const clock = { now: new Date('2026-11-01T00:00:00Z') };
		for (const action of ['release.install', 'rules.apply', 'release.rollback'])
			await audit(entry(action), live(dir));
		writeFileSync(
			live(dir),
			readFileSync(live(dir), 'utf8').replaceAll(
				/"ts":"[^"]+"/g,
				'"ts":"2026-10-01T00:00:00.000Z"',
			),
		);
		const before = readFileSync(live(dir));
		const owner = lstatSync(live(dir));
		const io = drillIo(clock);
		const head = rotateAudit(dir, io);
		expect(head?.seq).toBe(1);
		// the order: -a the live file, +a the one renamed over it, +i the sealed segment
		expect(io.calls).toEqual([
			`-a ${dir.split('/').at(-1)}/audit.jsonl`,
			`+a ${dir.split('/').at(-1)}/audit.jsonl`,
			`+i segments/${segmentName(1)}`,
		]);
		const one = sealed(dir, 1);
		expect(one.header).toMatchObject({
			audit_chain: 'seal',
			seq: 1,
			prev: null,
			bytes: before.length,
			lines: 3,
		});
		expect(one.body).toBe(before.toString('utf8'));
		expect(lstatSync(join(dir, SEGMENT_DIR, segmentName(1))).mode & 0o777).toBe(0o400);
		expect(lstatSync(join(dir, CHAIN_HEAD)).mode & 0o777).toBe(0o444);
		// the new live file: same owner, 0600, its START line first, readers skip it
		const now = lstatSync(live(dir));
		expect([now.uid, now.gid, now.mode & 0o777]).toEqual([owner.uid, owner.gid, 0o600]);
		expect(readFileSync(live(dir), 'utf8')).toBe(startLine(2, clock.now, segmentName(1)));
		expect(await readAudit(live(dir))).toEqual([]);
		expect(existsSync(join(dir, SEALING_NAME)) || existsSync(join(dir, NEXT_NAME))).toBe(false);
		expect(verifyChain(dir)).toEqual({ ok: true, segments: 1, pruned: 0, problems: [] });

		// a second month: segment 2 names segment 1's sha256 — the chain
		await audit(entry('rules.apply'), live(dir));
		clock.now = new Date('2026-12-02T00:00:00Z');
		rotateAudit(dir, drillIo(clock));
		expect(sealed(dir, 2).header).toMatchObject({
			seq: 2,
			prev: {
				name: segmentName(1),
				sha256: sha256(readFileSync(join(dir, SEGMENT_DIR, segmentName(1)))),
			},
		});
		expect(sealed(dir, 2).body.split('\n')[0]).toBe(
			startLine(2, new Date('2026-11-01T00:00:00Z'), segmentName(1)).trimEnd(),
		);
		expect(verifyChain(dir)).toEqual({ ok: true, segments: 2, pruned: 0, problems: [] });
	});

	test('NO LINE LOST: another process appends by path through the whole rotation', async () => {
		const dir = scratch();
		writeFileSync(
			live(dir),
			`${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', action: 'seed' })}\n`,
		);
		const N = 400;
		const writer = Bun.spawn(
			[
				process.execPath,
				'-e',
				`const {appendFileSync}=require('node:fs');for(let i=0;i<${N};i++)appendFileSync(${JSON.stringify(live(dir))},JSON.stringify({ts:new Date().toISOString(),action:'w'+i})+'\\n',{flag:'a'});`,
			],
			{ stdout: 'inherit', stderr: 'inherit' },
		);
		await Bun.sleep(5);
		rotateAudit(dir, drillIo({ now: new Date('2026-12-06T00:00:00Z') }));
		expect(await writer.exited).toBe(0);
		const lines = [sealed(dir, 1).body, readFileSync(live(dir), 'utf8')]
			.join('')
			.split('\n')
			.filter((line) => line.includes('"action":"w'));
		expect(lines.length).toBe(N);
		expect(new Set(lines.map((line) => JSON.parse(line).action)).size).toBe(N);
		expect(verifyChain(dir).ok).toBe(true);
	});

	test('THE SWAP WINDOW, deterministic: an append by path mid-swap lands in the old file; one that opened it before the rename and lands late is waited for', () => {
		const dir = scratch();
		writeFileSync(
			live(dir),
			`${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', action: 'seed' })}\n`,
		);
		let held = -1;
		let late = false;
		const io = {
			...drillIo({ now: new Date('2026-12-06T00:00:00Z') }),
			window(step: 'linked' | 'swapped') {
				if (step !== 'linked') return;
				// the agent's way: open by path, O_APPEND, one line — the path still names the old file
				appendFileSync(live(dir), `${JSON.stringify({ ts: 'x', action: 'mid-swap' })}\n`, {
					flag: 'a',
				});
				held = openSync(live(dir), 'a'); // an append that opened before the rename…
			},
			settle() {
				if (!late && held >= 0) {
					writeSync(held, `${JSON.stringify({ ts: 'x', action: 'late' })}\n`); // …and lands after it
					closeSync(held);
					late = true;
				}
			},
		};
		rotateAudit(dir, io);
		if (!late) {
			writeSync(held, `${JSON.stringify({ ts: 'x', action: 'late' })}\n`); // never waited for: written to a sealed-away inode
			closeSync(held);
		}
		const body = sealed(dir, 1).body;
		expect(body).toContain('"action":"mid-swap"');
		expect(body).toContain('"action":"late"');
		expect(readFileSync(live(dir), 'utf8')).toStartWith('{"audit_chain":"start"');
	});

	test('a crash between the link and the rename, or after a ready file, is finished by the next run', async () => {
		const dir = scratch();
		writeFileSync(
			live(dir),
			`${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', action: 'seed' })}\n`,
		);
		linkSync(live(dir), join(dir, SEALING_NAME)); // crashed after the link
		writeFileSync(
			join(dir, NEXT_NAME),
			startLine(2, new Date('2026-12-06T00:00:00Z'), segmentName(1)),
			{ mode: 0o600 },
		);
		const io = drillIo({ now: new Date('2026-12-06T00:00:00Z') });
		rotateAudit(dir, io);
		expect(sealed(dir, 1).body).toContain('"action":"seed"');
		expect(readFileSync(live(dir), 'utf8')).toStartWith('{"audit_chain":"start","seq":2');
		expect(verifyChain(dir).ok).toBe(true);
		// a ready file that never swapped is removed; nothing due
		writeFileSync(join(dir, NEXT_NAME), 'x');
		rotateAudit(dir, drillIo({ now: new Date('2026-12-06T00:00:00Z') }));
		expect(existsSync(join(dir, NEXT_NAME))).toBe(false);
	});

	test('retention: keep everything by default; only the declared months prune, leaving a tombstone the chain accepts', async () => {
		const dir = scratch();
		const clock = { now: new Date('2026-01-15T00:00:00Z') };
		for (const month of ['01', '02', '03']) {
			writeFileSync(
				live(dir),
				`${JSON.stringify({ ts: `2025-${month}-01T00:00:00.000Z`, action: `m${month}` })}\n`,
			);
			clock.now = new Date(`2026-${month}-15T00:00:00Z`);
			rotateAudit(dir, drillIo(clock));
		}
		clock.now = new Date('2030-01-01T00:00:00Z');
		rotateAudit(dir, drillIo(clock)); // no retention declared: nothing goes
		expect(readdirSync(join(dir, SEGMENT_DIR)).filter((n) => n.endsWith('.gz')).length).toBe(3);
		clock.now = addMonths(new Date('2026-02-15T00:00:00Z'), 24);
		const io = drillIo(clock);
		rotateAudit(dir, io, 24);
		expect(existsSync(join(dir, SEGMENT_DIR, segmentName(1)))).toBe(false);
		expect(existsSync(join(dir, SEGMENT_DIR, segmentName(2)))).toBe(false);
		expect(existsSync(join(dir, SEGMENT_DIR, segmentName(3)))).toBe(true);
		expect(
			JSON.parse(readFileSync(join(dir, SEGMENT_DIR, tombstoneName(1)), 'utf8')),
		).toMatchObject({ seq: 1, name: segmentName(1), reason: 'audit_retention_months=24' });
		expect(io.calls).toContain(`-i segments/${segmentName(1)}`);
		expect(verifyChain(dir)).toEqual({ ok: true, segments: 3, pruned: 2, problems: [] });
	});
});

describe('audit chain — every tamper is red', () => {
	async function chained(): Promise<string> {
		const dir = scratch();
		const clock = { now: new Date('2026-01-15T00:00:00Z') };
		for (const month of ['01', '02', '03']) {
			writeFileSync(
				live(dir),
				`${JSON.stringify({ ts: `2025-${month}-01T00:00:00.000Z`, action: `m${month}` })}\n`,
			);
			clock.now = new Date(`2026-${month}-15T00:00:00Z`);
			rotateAudit(dir, drillIo(clock));
		}
		expect(verifyChain(dir).ok).toBe(true);
		return dir;
	}
	const seg = (dir: string, seq: number) => join(dir, SEGMENT_DIR, segmentName(seq));

	test('an edited middle segment: its successor names another sha256', async () => {
		const dir = await chained();
		chmodSync(seg(dir, 1), 0o600);
		const bytes = readFileSync(seg(dir, 1));
		bytes[bytes.length - 5] ^= 0xff;
		writeFileSync(seg(dir, 1), bytes);
		expect(verifyChain(dir).problems.join('\n')).toMatch(
			new RegExp(
				`${segmentName(1)}: not a readable sealed segment|${segmentName(2)}: its header names the previous segment`,
			),
		);
	});

	test('a truncated NEWEST segment: the head names another sha256', async () => {
		const dir = await chained();
		chmodSync(seg(dir, 3), 0o600);
		const text = gunzipSync(readFileSync(seg(dir, 3)));
		writeFileSync(seg(dir, 3), Bun.gzipSync(text.subarray(0, text.indexOf(0x0a) + 1)));
		expect(verifyChain(dir).problems).toEqual([
			expect.stringMatching(new RegExp(`^${CHAIN_HEAD}: names ${segmentName(3)}`)),
		]);
	});

	test('a deleted segment, a renumbered one, a stray beyond the head, a live START that does not continue', async () => {
		const dir = await chained();
		unlinkSync(seg(dir, 2));
		expect(verifyChain(dir).problems[0]).toBe(
			`${segmentName(2)}: missing (no segment, no tombstone)`,
		);
		renameSync(seg(dir, 1), seg(dir, 2));
		expect(verifyChain(dir).problems).toContain(
			`${segmentName(1)}: missing (no segment, no tombstone)`,
		);
		expect(verifyChain(dir).problems).toContain(`${segmentName(2)}: its header says seq 1`);
		const fresh = await chained();
		writeFileSync(join(fresh, SEGMENT_DIR, segmentName(9)), 'x');
		expect(verifyChain(fresh).problems).toEqual([
			`${segmentName(9)}: beyond ${CHAIN_HEAD} (seq 3)`,
		]);
		unlinkSync(join(fresh, SEGMENT_DIR, segmentName(9)));
		writeFileSync(live(fresh), startLine(3, new Date(), segmentName(2)));
		expect(verifyChain(fresh).problems).toEqual([
			expect.stringMatching(/^audit\.jsonl: its START line continues seq 2/),
		]);
	});
});

describe('the readers after a rotation', () => {
	const read = (text: string) => (visit: (line: string) => boolean) => {
		for (const line of text.split('\n').filter(Boolean).reverse())
			if (visit(line)) return 'found' as const;
		return 'start' as const;
	};

	test("init's contact scan: a START newer than `since` is NOT KNOWN (rotated), never none; an older one changes nothing", () => {
		const text = `${startLine(2, new Date('2026-12-01T00:00:00Z'), segmentName(1))}${JSON.stringify({ ts: '2026-12-02T00:00:00Z', action: 'release.auto_rollback' })}\n`;
		expect(trailContact(read(text) as never, true, '2026-11-20T00:00:00Z')).toEqual({
			kind: 'rotated',
			started: '2026-12-01T00:00:00.000Z',
		});
		expect(trailContact(read(text) as never, true, '2026-12-01T12:00:00Z')).toEqual({
			kind: 'none',
		});
		const contact = `${text}${JSON.stringify({ ts: '2026-12-03T00:00:00Z', action: 'release.install' })}\n`;
		expect(trailContact(read(contact) as never, true, '2026-11-20T00:00:00Z')).toMatchObject({
			kind: 'contact',
			action: 'release.install',
		});
	});
});

describe('the root entry, its door and its units', () => {
	test('main refuses a non-root caller; parseArgs admits exactly rotate|verify, an absolute dir, a declared month count', async () => {
		const { main, parseArgs } = await import('../src/audit_rotate_main');
		if (process.getuid?.() !== 0) expect(main(['verify', '--audit-dir', '/x'])).toBe(2);
		expect(parseArgs(['rotate', '--audit-dir', '/srv/a/audit'])).toEqual({
			verb: 'rotate',
			dir: '/srv/a/audit',
			deleteAfterMonths: null,
		});
		expect(
			parseArgs(['rotate', '--audit-dir', '/a', '--delete-after-months', '120']),
		).toMatchObject({ deleteAfterMonths: 120 });
		expect(() => parseArgs(['verify', '--audit-dir', '/a', '--delete-after-months', '12'])).toThrow(
			/not an argument of verify/,
		);
		expect(() => parseArgs(['rotate', '--audit-dir', 'relative'])).toThrow(/not an argument/);
		expect(() => parseArgs(['rotate', '--delete-after-months', '0', '--audit-dir', '/a'])).toThrow(
			/not an argument/,
		);
		expect(() => parseArgs(['prune', '--audit-dir', '/a'])).toThrow(/usage/);
		expect(() => parseArgs(['rotate'])).toThrow(/--audit-dir/);
	});

	test("the door: chattr ±a/±i -- <absolute>, root's PATH, a failure throws", async () => {
		const { auditAttrExec, PROVISION_PATH } = await import('../src/exec');
		const calls: { argv: readonly string[]; env: Readonly<Record<string, string>> }[] = [];
		let code = 0;
		const door = auditAttrExec({
			run: (argv, options) => {
				calls.push({ argv, env: options.env });
				return { code, stdout: '', stderr: code ? 'Operation not supported' : '' };
			},
		});
		door.appendOnly('/s/audit/audit.jsonl', false);
		door.appendOnly('/s/audit/audit.jsonl', true);
		door.immutable('/s/audit/segments/x.gz', true);
		door.immutable('/s/audit/segments/x.gz', false);
		expect(calls.map((c) => c.argv.join(' '))).toEqual([
			'chattr -a -- /s/audit/audit.jsonl',
			'chattr +a -- /s/audit/audit.jsonl',
			'chattr +i -- /s/audit/segments/x.gz',
			'chattr -i -- /s/audit/segments/x.gz',
		]);
		expect(calls[0]?.env).toEqual({ PATH: PROVISION_PATH, LC_ALL: 'C' });
		expect(() => door.appendOnly('relative', true)).toThrow();
		code = 1;
		expect(() => door.immutable('/s/x', true)).toThrow(
			/chattr \+i \/s\/x: Operation not supported/,
		);
	});

	test('the units: a root oneshot running the fixed entry with the pinned Bun, writing the audit dir only; an hourly persistent timer; retention only when declared', async () => {
		const { derive } = await import('../src/provision/layout');
		const { unixDeclaration } = await import('./fixtures/provision_declaration');
		const { auditRotateCommand, auditRotateTimerBody, auditRotateUnitBody } = await import(
			'../src/provision/render/audit_rotate'
		);
		const keep = derive(unixDeclaration() as never);
		expect(auditRotateCommand(keep)).toBe(
			`${keep.bunBin} --no-env-file --no-install ${keep.agentDir}/src/audit_rotate_main.ts rotate --audit-dir ${keep.state.audit}`,
		);
		const unit = auditRotateUnitBody(keep);
		for (const line of [
			'Type=oneshot',
			'User=root',
			'Environment=',
			'ProtectSystem=strict',
			`ReadWritePaths=${keep.state.audit}`,
			'NoNewPrivileges=yes',
		])
			expect(unit.split('\n')).toContain(line);
		expect(auditRotateTimerBody(keep).split('\n')).toEqual(
			expect.arrayContaining(['OnCalendar=hourly', 'Persistent=true', 'WantedBy=timers.target']),
		);
		const pruning = derive({
			...(unixDeclaration() as object),
			audit_retention_months: 120,
		} as never);
		expect(auditRotateCommand(pruning)).toEndWith(' --delete-after-months 120');
		expect(() =>
			derive({ ...(unixDeclaration() as object), audit_retention_months: 6 } as never),
		).toThrow(/audit_retention_months.*12-1200/);
	});
});

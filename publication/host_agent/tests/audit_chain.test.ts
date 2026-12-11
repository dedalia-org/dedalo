/**
 * THE AUDIT ROTATION DRILL (owner ruling 2026-12-06 #5): a REAL rotation on a scratch audit
 * directory — the real writer (audit.ts), real files, real gzip, real sha256, a second process
 * appending while the swap runs — then the chain verified, then every tamper red. Only the
 * attribute calls (chattr: root's) are recorded instead of run, and their order is asserted.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import {
	appendFileSync,
	chmodSync,
	chownSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	fsyncSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	truncateSync,
	unlinkSync,
	writeFileSync,
	writeSync,
	closeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { audit, readAudit } from '../src/audit';
import { appendTrailLine, gateSeams, MAX_REOPENS } from '../src/audit_append';
import { flockIo } from '../src/provision/flock';
import {
	addMonths,
	CAPTURE_NAME,
	CHAIN_HEAD,
	type ChainIo,
	type ChainStep,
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
const children: { kill(): void }[] = [];
afterEach(() => {
	for (const child of children.splice(0)) child.kill(); // a parked writer never outlives its test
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

/**
 * The drill's model of the kernel's append-only rule, PER INODE (the flag follows the inode across
 * link and rename): Linux refuses chown/chmod on a +a inode with EPERM. Shared across one test's
 * runs (a crash run, then the run that finishes it), keyed by device+inode.
 */
const appendOnlyInodes = new Set<string>();
const inodeKey = (path: string): string | null => {
	if (!existsSync(path)) return null;
	const st = statSync(path);
	return `${st.dev}:${st.ino}`;
};

function drillIo(clock: { now: Date }): ChainIo & { calls: string[] } {
	const calls: string[] = [];
	return {
		calls,
		attr: {
			appendOnly: (path, on) => {
				const key = inodeKey(path);
				if (key !== null) on ? appendOnlyInodes.add(key) : appendOnlyInodes.delete(key);
				calls.push(`${on ? '+a' : '-a'} ${path.split('/').slice(-2).join('/')}`);
			},
			immutable: (path, on) =>
				calls.push(`${on ? '+i' : '-i'} ${path.split('/').slice(-2).join('/')}`),
		},
		seize: (path) => {
			const key = inodeKey(path);
			if (key !== null && appendOnlyInodes.has(key)) {
				throw Object.assign(new Error(`EPERM: operation not permitted, chown '${path}'`), { code: 'EPERM' });
			}
			chmodSync(path, 0o400);
			calls.push(`seize ${path.split('/').slice(-2).join('/')}`);
		},
		sync: (fd) => {
			// the capture must not exist yet: durable bytes FIRST, then the record that claims them
			const captured = dirs.some(d => existsSync(join(d, CAPTURE_NAME)));
			calls.push(`sync${captured ? ' AFTER capture' : ''}`);
			fsyncSync(fd);
		},
		now: () => clock.now,
		settle: () => Bun.sleepSync(20),
		say: () => {},
	};
}

const live = (dir: string): string => join(dir, 'audit.jsonl');
const base = (dir: string): string => dir.split('/').at(-1) as string;
const AUDIT = join(import.meta.dir, '../src/audit.ts');
const APPEND = join(import.meta.dir, '../src/audit_append.ts');

/**
 * Another PROCESS appending through THE AGENT'S DOOR — audit() of src/audit.ts (review of
 * f625296fa1 #1/#2: the gate races the production writer, not the helper behind it). Each name is
 * one entry, `detail.n` = the name. `hold` parks the FIRST append at a seam — 'lock' holding the
 * shared lock, 'open' with the file open and no lock yet — after writing `<dir>/ready`, until
 * `<dir>/go` exists; once that parked append has returned it writes `<dir>/done`.
 */
function writer(dir: string, names: string[], hold: 'lock' | 'open' | null, pace = 0) {
	const at = (name: string) => JSON.stringify(join(dir, name));
	const park = `async()=>{if(parked)return;parked=true;writeFileSync(${at('ready')},'');while(!existsSync(${at('go')}))await Bun.sleep(2);}`;
	// registered through gateSeams: audit() refuses any other non-empty seams (review of 047266ae2d #1)
	const seams = hold === null ? '{}' : `gateSeams({${hold === 'lock' ? 'afterLock' : 'afterOpen'}:${park}})`;
	const child = Bun.spawn(
		[
			process.execPath,
			'-e',
			`const {existsSync,writeFileSync}=require('node:fs');const {audit}=require(${JSON.stringify(AUDIT)});const {gateSeams}=require(${JSON.stringify(APPEND)});let parked=false;(async()=>{for(const n of ${JSON.stringify(names)}){await audit({actor:'drill',action:'rules.apply',outcome:'ok',detail:{n}},${JSON.stringify(live(dir))},${seams});if(parked&&!existsSync(${at('done')}))writeFileSync(${at('done')},'');${pace > 0 ? `await Bun.sleep(${pace});` : ''}}})();`,
		],
		{ stdout: 'ignore', stderr: 'inherit' },
	);
	children.push(child);
	return child;
}

/** The writer's entry names in a trail text, in order. */
function namesIn(text: string): string[] {
	return text
		.split('\n')
		.filter((line) => line.includes('"detail":{"n":'))
		.map((line) => (JSON.parse(line) as { detail: { n: string } }).detail.n);
}

async function until(probe: () => boolean): Promise<void> {
	for (let i = 0; i < 2000 && !probe(); i++) await Bun.sleep(2);
	expect(probe()).toBe(true);
}

const seed = (dir: string) =>
	writeFileSync(live(dir), `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', action: 'seed' })}\n`);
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
		// not due, still: +a re-asserted on the live file every run (review of becc9cc4c6 #6)
		expect(io.calls).toEqual([`+a ${base(dir)}/audit.jsonl`]);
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
		// the order: +a re-asserted, the live bytes made durable BEFORE the capture claims them, -a
		// the live file, +a the one renamed over it, the set-aside inode seized and +a (RCY-101), +i
		// the segment, -a the sealing link only to unlink it
		expect(io.calls).toEqual([
			`+a ${base(dir)}/audit.jsonl`,
			'sync',
			`-a ${base(dir)}/audit.jsonl`,
			`+a ${base(dir)}/audit.jsonl`,
			`seize ${base(dir)}/${SEALING_NAME}`,
			`+a ${base(dir)}/${SEALING_NAME}`,
			`+i segments/${segmentName(1)}`,
			`-a ${base(dir)}/${SEALING_NAME}`,
		]);
		expect(existsSync(join(dir, CAPTURE_NAME))).toBe(false);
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

	test('NO LINE LOST: another process appends through audit() through the whole rotation', async () => {
		const dir = scratch();
		seed(dir);
		const N = 400;
		const child = writer(
			dir,
			Array.from({ length: N }, (_, i) => `w${i}`),
			null,
			1,
		);
		// the rotation starts once the writer is under way, and lands lines on both sides
		await until(() => namesIn(readFileSync(live(dir), 'utf8')).length > 40);
		rotateAudit(dir, drillIo({ now: new Date('2026-12-06T00:00:00Z') }));
		expect(await child.exited).toBe(0);
		const sides = [sealed(dir, 1).body, readFileSync(live(dir), 'utf8')].map(namesIn);
		expect(sides[0]?.length).toBeGreaterThan(0);
		expect(sides[1]?.length).toBeGreaterThan(0);
		const all = sides.flat();
		expect(all.length).toBe(N);
		expect(new Set(all).size).toBe(N);
		expect(verifyChain(dir).ok).toBe(true);
	});

	test('THE FENCE, a seam not a timer: an audit() holding its lock across the swap is waited for and sealed', async () => {
		const dir = scratch();
		seed(dir);
		const child = writer(dir, ['held'], 'lock');
		await until(() => existsSync(join(dir, 'ready')));
		const steps: string[] = [];
		const io = {
			...drillIo({ now: new Date('2026-12-06T00:00:00Z') }),
			// the rotator waits on the lock: release the parked append from INSIDE that wait, and wait
			// for it to have RETURNED (its done file) — a handshake, no time budget (review #8)
			settle() {
				if (!steps.includes('locked') && !existsSync(join(dir, 'go'))) {
					steps.push('waited');
					writeFileSync(join(dir, 'go'), '');
					for (let i = 0; i < 10_000 && !existsSync(join(dir, 'done')); i++) Bun.sleepSync(1);
				}
			},
			window(step: ChainStep) {
				steps.push(step);
				// never waited (no fence): release it after the seal — its line then goes nowhere
				if (step === 'head') writeFileSync(join(dir, 'go'), '');
			},
		};
		rotateAudit(dir, io);
		expect(await child.exited).toBe(0);
		expect(steps.indexOf('waited')).toBeGreaterThanOrEqual(0);
		expect(steps.indexOf('waited')).toBeLessThan(steps.indexOf('locked'));
		expect(namesIn(sealed(dir, 1).body)).toEqual(['held']);
		expect(namesIn(readFileSync(live(dir), 'utf8'))).toEqual([]);
		expect(verifyChain(dir).ok).toBe(true);
	});

	test('THE FENCE: an audit() that opened the old file before the swap and locks after it re-opens the new one', async () => {
		const dir = scratch();
		seed(dir);
		const child = writer(dir, ['late'], 'open');
		await until(() => existsSync(join(dir, 'ready')));
		rotateAudit(dir, drillIo({ now: new Date('2026-12-06T00:00:00Z') }));
		writeFileSync(join(dir, 'go'), '');
		expect(await child.exited).toBe(0);
		expect(namesIn(sealed(dir, 1).body)).toEqual([]);
		expect(namesIn(readFileSync(live(dir), 'utf8'))).toEqual(['late']);
		expect(readFileSync(live(dir), 'utf8')).toStartWith('{"audit_chain":"start"');
		expect(verifyChain(dir).ok).toBe(true);
	});

	test('THE FENCE REFUSES, never guesses: an append that never releases → the rotation refuses and touches nothing', async () => {
		const dir = scratch();
		seed(dir);
		const before = readFileSync(live(dir));
		writer(dir, ['stuck'], 'lock'); // parked holding its shared lock; never released (afterEach kills it)
		await until(() => existsSync(join(dir, 'ready')));
		const io = { ...drillIo({ now: new Date('2026-12-06T00:00:00Z') }), settle: () => Bun.sleepSync(1) };
		expect(() => rotateAudit(dir, io)).toThrow(/an append still holds .* refused to rotate under it/);
		expect(io.calls).toEqual([`+a ${base(dir)}/audit.jsonl`]);
		expect(readFileSync(live(dir))).toEqual(before);
		for (const name of [SEALING_NAME, NEXT_NAME, CHAIN_HEAD, SEGMENT_DIR])
			expect(existsSync(join(dir, name))).toBe(false);
	});

	test("an append past its lock wait fails (and writes nothing); one rotated under it MAX_REOPENS times in a row fails (and no inode holds its line)", async () => {
		const dir = scratch();
		seed(dir);
		const before = readFileSync(live(dir), 'utf8');
		const lock = flockIo();
		const fd = openSync(live(dir), 'r');
		try {
			expect(lock.tryFlock(fd, 'ex')).toBe(true); // a rotation that hung, holding the trail
			// raced against a 3 s bound: an unbounded wait is a red leg here, never a hung suite
			const bounded = Promise.race([
				appendTrailLine(live(dir), 'x\n', gateSeams({ waitMs: 50 })),
				Bun.sleep(3000).then(() => {
					throw new Error('the append waited past 3 s: its lock wait is unbounded');
				}),
			]);
			await expect(bounded).rejects.toThrow(
				`audit: '${live(dir)}' stayed locked past 50 ms (a rotation hung)`,
			);
		} finally {
			lock.unlock(fd);
		}
		expect(readFileSync(live(dir), 'utf8')).toBe(before);
		// every attempt: a fresh file renamed over the path between the open and the lock
		const kept: string[] = [join(dir, 'kept-0')];
		linkSync(live(dir), kept[0] as string);
		await expect(
			appendTrailLine(live(dir), 'lost?\n', gateSeams({
				afterOpen: async () => {
					const fresh = join(dir, `fresh-${kept.length}`);
					writeFileSync(fresh, '');
					const keep = join(dir, `kept-${kept.length}`);
					linkSync(fresh, keep);
					kept.push(keep);
					renameSync(fresh, live(dir));
				},
			})),
		).rejects.toThrow(`audit: '${live(dir)}' rotated under ${MAX_REOPENS} appends in a row`);
		expect(kept.length).toBe(MAX_REOPENS + 1);
		for (const path of [...kept, live(dir)]) expect(readFileSync(path, 'utf8')).not.toContain('lost?');
	});

	// RCY-101: the set-aside inode is the agent's own file with +a off for an instant. Whatever its
	// owner writes into it after the capture — by path or through a descriptor opened earlier —
	// never becomes a sealed segment that verifies as intact.
	const forgeries: Array<[string, (dir: string, fd: number) => void]> = [
		['truncated by path', (dir) => truncateSync(join(dir, SEALING_NAME), 0)],
		['rewritten by path', (dir) => writeFileSync(join(dir, SEALING_NAME), '{"forged":1}\n')],
		['rewritten in place through an earlier descriptor', (_dir, fd) => writeSync(fd, 'XXXX', 0)],
	];
	for (const [how, forge] of forgeries) {
		test(`RCY-101: the sealing file ${how} after the capture → refused, nothing sealed, kept as evidence`, () => {
			const dir = scratch();
			seed(dir);
			const fd = openSync(live(dir), 'r+'); // the agent's descriptor, opened before the rotation
			const io = drillIo({ now: new Date('2026-12-06T00:00:00Z') });
			try {
				expect(() =>
					rotateAudit(dir, {
						...io,
						window(step: ChainStep) {
							if (step !== 'renamed') return;
							chmodSync(join(dir, SEALING_NAME), 0o600); // the owner, before root seized it
							forge(dir, fd);
						},
					}),
				).toThrow('no longer begins with the');
			} finally {
				closeSync(fd);
			}
			expect(existsSync(join(dir, CHAIN_HEAD))).toBe(false);
			expect(existsSync(join(dir, SEGMENT_DIR, segmentName(1)))).toBe(false);
			expect(existsSync(join(dir, SEALING_NAME))).toBe(true);
			// seized and +a BEFORE the lock went (the swap's last step), not later
			expect(io.calls.slice(0, 6)).toEqual([
				`+a ${base(dir)}/audit.jsonl`,
				'sync',
				`-a ${base(dir)}/audit.jsonl`,
				`+a ${base(dir)}/audit.jsonl`,
				`seize ${base(dir)}/${SEALING_NAME}`,
				`+a ${base(dir)}/${SEALING_NAME}`,
			]);
			// every later run refuses too: never sealed as intact
			expect(() => rotateAudit(dir, drillIo({ now: new Date('2026-12-06T00:00:00Z') }))).toThrow(
				'no longer begins with the',
			);
		});
	}

	test('RCY-101: bytes appended past the capture by a writer that bypassed the lock are sealed as evidence and said', () => {
		const dir = scratch();
		seed(dir);
		const before = readFileSync(live(dir));
		const said: string[] = [];
		rotateAudit(dir, {
			...drillIo({ now: new Date('2026-12-06T00:00:00Z') }),
			say: (line) => said.push(line),
			window(step: ChainStep) {
				if (step === 'renamed') appendFileSync(join(dir, SEALING_NAME), '{"late":1}\n');
			},
		});
		const one = sealed(dir, 1);
		expect(one.header).toMatchObject({ captured_bytes: before.length, bytes: before.length + 11 });
		expect(one.body).toBe(`${before.toString('utf8')}{"late":1}\n`);
		expect(said.join('\n')).toContain('bypassed the append lock');
		expect(verifyChain(dir).ok).toBe(true);
	});

	// review of 3b21825d40 (S3): call ORDER cannot tell where the seize happens relative to the lock —
	// a seize moved to sealPending's start (after closeSync released the lock) keeps the same order.
	// Measured at 'swapped' (the swap's last step, the lock still held: closeSync is after it), and
	// by a non-blocking flock of our own on the set-aside inode, which must still be refused there.
	test('RCY-101: the set-aside inode is seized and +a WHILE the swap still holds the exclusive lock', () => {
		const dir = scratch();
		seed(dir);
		let atSwapped: string[] = [];
		let lockHeld = false;
		const io = drillIo({ now: new Date('2026-12-06T00:00:00Z') });
		rotateAudit(dir, {
			...io,
			window(step: ChainStep) {
				if (step !== 'swapped') return;
				atSwapped = [...io.calls];
				const fd = openSync(join(dir, SEALING_NAME), 'r');
				try {
					lockHeld = !flockIo().tryFlock(fd, 'ex');
				} finally {
					closeSync(fd);
				}
			},
		});
		expect(atSwapped).toContain(`seize ${base(dir)}/${SEALING_NAME}`);
		expect(atSwapped).toContain(`+a ${base(dir)}/${SEALING_NAME}`);
		expect(lockHeld).toBe(true);
	});

	test('RCY-101: a crash after the rename leaves the old inode the agent\'s; the next run seizes it BEFORE reading, then proves the capture', () => {
		const dir = scratch();
		seed(dir);
		const now = { now: new Date('2026-12-06T00:00:00Z') };
		expect(() =>
			rotateAudit(dir, {
				...drillIo(now),
				window(step: ChainStep) {
					if (step === 'renamed') throw new Error('crash at renamed');
				},
			}),
		).toThrow('crash at renamed');
		writeFileSync(join(dir, SEALING_NAME), '{"forged":1}\n'); // the owner, in the crash's window
		const io = drillIo(now);
		expect(() => rotateAudit(dir, io)).toThrow('no longer begins with the');
		expect(io.calls.slice(0, 3)).toEqual([
			`-a ${base(dir)}/${SEALING_NAME}`,
			`seize ${base(dir)}/${SEALING_NAME}`,
			`+a ${base(dir)}/${SEALING_NAME}`,
		]);
		expect(existsSync(join(dir, CHAIN_HEAD))).toBe(false);
	});

	const STEPS: ChainStep[] = [
		'locked',
		'captured',
		'append-off',
		'linked',
		'renamed',
		'swapped',
		'segment',
		'sealed',
		'head',
	];
	for (const crash of STEPS) {
		test(`a crash at '${crash}' is finished by the next run: one segment, sealed once, +a re-asserted`, () => {
			const dir = scratch();
			seed(dir);
			const now = { now: new Date('2026-12-06T00:00:00Z') };
			expect(() =>
				rotateAudit(dir, {
					...drillIo(now),
					window(step: ChainStep) {
						if (step === crash) throw new Error(`crash at ${step}`);
					},
				}),
			).toThrow(`crash at ${crash}`);
			const io = drillIo(now);
			rotateAudit(dir, io);
			expect(io.calls).toContain(`+a ${base(dir)}/audit.jsonl`);
			expect(verifyChain(dir)).toEqual({ ok: true, segments: 1, pruned: 0, problems: [] });
			expect(sealed(dir, 1).body).toBe(
				`${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', action: 'seed' })}\n`,
			);
			expect(existsSync(join(dir, SEALING_NAME)) || existsSync(join(dir, NEXT_NAME))).toBe(false);
			expect(readFileSync(live(dir), 'utf8')).toBe(startLine(2, now.now, segmentName(1)));
			// and a third run changes nothing
			rotateAudit(dir, drillIo(now));
			expect(verifyChain(dir).segments).toBe(1);
		});
	}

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

	test("a crash after the link, then an agent append, then the next run: the swap is redone, its START dated after every entry it seals (review of f625296fa1 #6)", async () => {
		const dir = scratch();
		seed(dir);
		const crashedAt = new Date('2026-06-01T00:00:00Z'); // the START the crashed run stamped
		expect(() =>
			rotateAudit(dir, {
				...drillIo({ now: crashedAt }),
				window(step: ChainStep) {
					if (step === 'linked') throw new Error('crash at linked');
				},
			}),
		).toThrow('crash at linked');
		await audit(entry('rules.apply'), live(dir)); // the agent goes on appending to the old inode
		const now = new Date(Date.now() + 1000);
		rotateAudit(dir, drillIo({ now }));
		expect(verifyChain(dir)).toEqual({ ok: true, segments: 1, pruned: 0, problems: [] });
		const body = sealed(dir, 1).body;
		expect(body).toContain('"action":"rules.apply"');
		const start = JSON.parse(readFileSync(live(dir), 'utf8').split('\n')[0] as string) as { started: string };
		expect(start.started).toBe(now.toISOString());
		for (const line of body.split('\n').filter(Boolean))
			expect((JSON.parse(line) as { ts: string }).ts < start.started).toBe(true);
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

	test('an edited middle segment, re-gzipped VALIDLY: its successor names another sha256', async () => {
		const dir = await chained();
		chmodSync(seg(dir, 1), 0o600);
		const text = gunzipSync(readFileSync(seg(dir, 1))).toString('utf8');
		writeFileSync(seg(dir, 1), Bun.gzipSync(Buffer.from(text.replace('"m01"', '"mXX"'))));
		expect(verifyChain(dir).problems).toEqual([
			expect.stringMatching(
				new RegExp(`^${segmentName(2)}: its header names the previous segment .*"name":"${segmentName(1)}"`),
			),
		]);
	});

	test('a corrupted gzip: not a readable sealed segment', async () => {
		const dir = await chained();
		chmodSync(seg(dir, 1), 0o600);
		const bytes = readFileSync(seg(dir, 1));
		bytes[bytes.length - 5] ^= 0xff;
		writeFileSync(seg(dir, 1), bytes);
		expect(verifyChain(dir).problems[0]).toBe(
			`${segmentName(1)}: not a readable sealed segment (gzip or header broken)`,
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
		expect(verifyChain(dir).problems[1]).toStartWith(
			`${segmentName(3)}: its header names the previous segment {"name":"${segmentName(2)}"`,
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

/**
 * ONE AGENT-SIDE WRITER OF THE TRAIL (review of f625296fa1 #1): a module that names the trail and
 * can open a file for writing is a writer, unless it is listed here with its reason. The fence
 * tests above race audit() itself; this keeps a second writer from appearing beside it.
 */
const TRAIL_REF = /\b(AUDIT_FILE_NAME|auditPath|auditFile)\b|audit\.jsonl/;
/**
 * Every way a module can put bytes into (or take them from) a file it names (review of 047266ae2d
 * #4): the write calls, a stream or a Bun writer, truncation, O_* write/truncate flags, an open
 * whose flag string writes ('w', 'a', 'r+', 'wx', 'as+'…), and a rename/copy/link onto a path —
 * each as a CALL (an 'rename' action label or a 'symlink' file type is not one).
 */
const WRITE_CALLS = String.raw`\b(appendFile|appendFileSync|writeFile|writeFileSync|createWriteStream|writeSync|writev|writevSync|truncate|truncateSync|ftruncate|ftruncateSync|rename|renameSync|copyFile|copyFileSync|cp|cpSync|link|linkSync|symlink|symlinkSync)\s*\(|Bun\.write\b|\.writer\(|\bO_TRUNC\b`;
const OPEN_FLAGS = String.raw`\bopen(?:Sync)?\s*\([\s\S]{0,200}?['"\x60](?:[wa][xs]?\+?|rs?\+)['"\x60]`;
const OPENS_FOR_WRITE = new RegExp(`${WRITE_CALLS}|\\b(O_WRONLY|O_RDWR|O_APPEND)\\b|${OPEN_FLAGS}`);
const WRITES_BYTES = new RegExp(`${WRITE_CALLS}|${OPEN_FLAGS}`);
const TRAIL_WRITERS: Readonly<Record<string, string>> = {
	'audit_append.ts': 'THE writer: appendTrailLine, under the rotation fence',
	'audit_chain.ts': "root's rotator: the ready file (START) and the sealed segments, never an agent append",
	// the outcome is gated, not trusted: tests/provision_plan.test.ts PROVISION_NEVER_REWRITES (asserted below)
	'provision/apply.ts': "root's provisioner: creates the trail ONCE, empty, when absent, and seals it +a — never writes a present one",
};
const PROVISION_NEVER_REWRITES = "test('the token and the audit log are never rewritten, whatever they hold'";
/** Open-and-close probes only (they never write a byte nor truncate: held below). */
const TRAIL_PROBES: Readonly<Record<string, string>> = {
	'instance/roots.ts': "bootPreflight's append-only and O_APPEND probes",
};
function trailWriters(files: readonly { file: string; text: string }[]): string[] {
	const found: string[] = [];
	for (const { file, text } of files) {
		const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
		if (!TRAIL_REF.test(code) || !OPENS_FOR_WRITE.test(code) || file in TRAIL_WRITERS) continue;
		if (file in TRAIL_PROBES && !WRITES_BYTES.test(code)) continue;
		found.push(file);
	}
	return found;
}

describe('the one trail writer', () => {
	test('no agent-side module but audit_append.ts writes the trail; audit.ts reaches it only through appendTrailLine', () => {
		const SRC = join(import.meta.dir, '..', 'src');
		const files = readdirSync(SRC, { recursive: true })
			.map(String)
			.filter((file) => file.endsWith('.ts'))
			.map((file) => ({ file, text: readFileSync(join(SRC, file), 'utf8') }));
		expect(files.length).toBeGreaterThan(20);
		expect(trailWriters(files)).toEqual([]);
		// every listed writer and probe exists (no stale entry); apply.ts's reason is a gate
		for (const file of [...Object.keys(TRAIL_WRITERS), ...Object.keys(TRAIL_PROBES)])
			expect([file, files.some((f) => f.file === file)]).toEqual([file, true]);
		expect(readFileSync(join(import.meta.dir, 'provision_plan.test.ts'), 'utf8')).toContain(PROVISION_NEVER_REWRITES);
		// planted: audit.ts back on appendFile, a second writer (provision/ included), a probe that writes — each red
		const auditTs = files.find((f) => f.file === 'audit.ts')?.text ?? '';
		expect(auditTs).toContain('appendTrailLine(path,');
		for (const planted of [
			{ file: 'audit.ts', text: auditTs.replace('await appendTrailLine(path, `${serialized}\\n`, seams);', "await appendFile(path, `${serialized}\\n`, { flag: 'a' });") },
			{ file: 'media/x.ts', text: "import { auditPath } from '../audit';\nappendFileSync(auditPath(), line);" },
			{ file: 'instance/roots.ts', text: 'const f = AUDIT_FILE_NAME;\nwriteSync(openSync(f, FS.O_WRONLY | FS.O_APPEND), "x");' },
			{ file: 'instance/roots.ts', text: 'const f = AUDIT_FILE_NAME;\ncloseSync(openSync(f, FS.O_WRONLY | FS.O_TRUNC));' },
			{ file: 'provision/plan.ts', text: "writeFileSync(layout.state.auditFile, '');" },
			{ file: 'media/s.ts', text: "const s = createWriteStream(auditPath(), { flags: 'a' });" },
			{ file: 'media/o.ts', text: "const h = await open(join(dir, AUDIT_FILE_NAME), 'a');" },
			{ file: 'media/r.ts', text: "const fd = openSync(auditPath(), 'r+');" },
			{ file: 'media/t.ts', text: 'truncateSync(auditPath(), 0);' },
			{ file: 'media/f.ts', text: 'ftruncateSync(fd); // of auditPath()\nconst p = auditPath();' },
			{ file: 'media/w.ts', text: 'const w = Bun.file(auditPath()).writer();' },
			{ file: 'media/n.ts', text: "renameSync(tmp, auditPath());" },
		])
			expect([planted.file, trailWriters([planted])]).toEqual([planted.file, [planted.file]]);
		expect(trailWriters([{ file: 'media/y.ts', text: '// auditPath appendFile in a comment\nconst x = 1;' }])).toEqual([]);
		// controls: a reader of the trail, and the probes as they are, are not writers
		expect(trailWriters([{ file: 'media/r2.ts', text: "const fd = openSync(auditPath(), 'r');\nreadSync(fd, buf);" }])).toEqual([]);
		expect(trailWriters([{ file: 'instance/roots.ts', text: 'const f = AUDIT_FILE_NAME;\ncloseSync(openSync(f, FS.O_WRONLY | FS.O_APPEND));' }])).toEqual([]);
	});
});

/**
 * THE GATES-ONLY SEAMS ARE A STRUCTURE (review of 047266ae2d #1, the gatePin precedent):
 * appendTrailLine honours seams only when `gateSeams` registered them. This census holds the one
 * way in: no module under src/ reaches `gateSeams` — by any import form (named, aliased,
 * namespace, dynamic, require, re-export, a property read). The violations, or [].
 */
function gateSeamsImports(files: readonly { file: string; text: string }[]): string[] {
	const found: string[] = [];
	for (const { file, text: source } of files) {
		if (file === 'audit_append.ts') continue;
		const text = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, ''); // comments may name it
		for (const m of text.matchAll(/\b(?:import|export)\s+(type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]*audit_append(?:\.ts)?)['"]/g)) {
			const clause = m[2] as string;
			if (/\*/.test(clause)) found.push(`${file}: namespace import/export of ${m[3]}`);
			const named = clause.match(/\{([\s\S]*)\}/)?.[1] ?? '';
			for (const binding of named.split(',').map((b) => b.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]))
				if (binding === 'gateSeams') found.push(`${file}: imports gateSeams`);
		}
		if (/\b(import|require)\s*\(\s*['"`][^'"`]*audit_append/.test(text)) found.push(`${file}: loads audit_append dynamically`);
		if (/\bgateSeams\b/.test(text.replace(/\b(?:import|export)\s+[\s\S]*?from\s+['"][^'"]*['"]/g, ''))) found.push(`${file}: names gateSeams`);
	}
	return [...new Set(found)];
}

describe('the gates-only seams', () => {
	test('unregistered seams are refused before the open, through audit() too; none and registered ones are honoured', async () => {
		const dir = scratch();
		seed(dir);
		const before = readFileSync(live(dir), 'utf8');
		let touched = false;
		const forged = { afterOpen: async () => { touched = true; } };
		await expect(appendTrailLine(live(dir), 'forged\n', forged)).rejects.toThrow(
			'audit: gates-only seams (afterOpen) reached appendTrailLine from a caller that is not a gate — refused',
		);
		await expect(appendTrailLine(live(dir), 'forged\n', { waitMs: 0 })).rejects.toThrow(/gates-only seams \(waitMs\)/);
		// a copy of a registered one is not registered
		await expect(appendTrailLine(live(dir), 'forged\n', { ...gateSeams({ waitMs: 50 }) })).rejects.toThrow(/not a gate/);
		await audit({ actor: 'drill', action: 'rules.apply', outcome: 'ok' }, live(dir), forged);
		expect(touched).toBe(false);
		expect(readFileSync(live(dir), 'utf8')).toBe(before);
		await appendTrailLine(live(dir), 'plain\n');
		await appendTrailLine(live(dir), 'empty\n', {});
		await appendTrailLine(live(dir), 'gate\n', gateSeams({ afterOpen: async () => { touched = true; } }));
		expect(touched).toBe(true);
		expect(readFileSync(live(dir), 'utf8')).toBe(`${before}plain\nempty\ngate\n`);
		expect(Object.isFrozen(gateSeams({}))).toBe(true);
	});

	test('no module under src/ reaches gateSeams, by any form', () => {
		const SRC = join(import.meta.dir, '..', 'src');
		const files = readdirSync(SRC, { recursive: true })
			.map(String)
			.filter((file) => file.endsWith('.ts'))
			.map((file) => ({ file, text: readFileSync(join(SRC, file), 'utf8') }));
		expect(files.find((f) => f.file === 'audit_append.ts')?.text).toContain('export function gateSeams(');
		expect(gateSeamsImports(files)).toEqual([]);
		for (const planted of [
			"import { gateSeams } from './audit_append';",
			"import {\n\tappendTrailLine,\n\tgateSeams as g,\n} from '../audit_append';",
			"import * as A from './audit_append';",
			"const A = await import('./audit_append');",
			"const A = require(\n\t'../audit_append.ts');",
			"export { gateSeams } from './audit_append';",
			"export * from './audit_append';",
			'const g = mod.gateSeams;',
		])
			expect([planted, gateSeamsImports([{ file: 'x/y.ts', text: planted }]).length > 0]).toEqual([planted, true]);
		// controls: audit.ts's production import is clean; a comment naming it is not a reach
		expect(gateSeamsImports([{ file: 'a.ts', text: '/** see `gateSeams` */\n// gateSeams\nconst x = 1;' }])).toEqual([]);
		expect(gateSeamsImports([{ file: 'audit.ts', text: "import { type AppendSeams, appendTrailLine } from './audit_append';" }])).toEqual([]);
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
		const { parseArgs } = await import('../src/audit_rotate_main');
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

	test("ROOT_IO is root's real clock, a real 250 ms settle and a stdout journal line", async () => {
		const { ROOT_IO } = await import('../src/audit_rotate_main');
		const before = Date.now();
		const now = ROOT_IO.now().getTime();
		expect(now).toBeGreaterThanOrEqual(before);
		expect(now).toBeLessThanOrEqual(Date.now());
		const started = performance.now();
		ROOT_IO.settle();
		expect(performance.now() - started).toBeGreaterThanOrEqual(245);
		const log = spyOn(console, 'log').mockImplementation(() => {});
		try {
			ROOT_IO.say('[audit-rotate] chain: 1 segment(s)');
			expect(log.mock.calls).toEqual([['[audit-rotate] chain: 1 segment(s)']]);
		} finally {
			log.mockRestore();
		}
	});

	// review of 3b21825d40 (S3): the PRODUCTION seize and sync, not the drill's stand-ins.
	test.if(process.getuid?.() !== 0)('ROOT_IO.seize attempts the chown to root (EPERM as non-root, file untouched); ROOT_IO.sync fsyncs the descriptor', async () => {
		const { ROOT_IO } = await import('../src/audit_rotate_main');
		const dir = scratch();
		const file = join(dir, 'audit.jsonl');
		expect(() => ROOT_IO.seize(file)).toThrow(/EPERM|operation not permitted/);
		expect(lstatSync(file).mode & 0o777).toBe(0o600); // chown first: a refused chown never half-seizes
		const fd = openSync(file, 'r');
		try {
			expect(() => ROOT_IO.sync(fd)).not.toThrow();
			expect(() => ROOT_IO.sync(999_999)).toThrow(/EBADF/); // it really reaches fsync(2)
		} finally {
			closeSync(fd);
		}
	});

	test.if(process.getuid?.() === 0)('ROOT_IO.seize makes the file root:root 0400', async () => {
		const { ROOT_IO } = await import('../src/audit_rotate_main');
		const dir = scratch();
		const file = join(dir, 'audit.jsonl');
		chownSync(file, 1, 1);
		ROOT_IO.seize(file);
		const st = lstatSync(file);
		expect([st.uid, st.gid, st.mode & 0o777]).toEqual([0, 0, 0o400]);
	});

	test.if(process.getuid?.() !== 0)('main() itself refuses a non-root caller (2), touching nothing', async () => {
		const { main } = await import('../src/audit_rotate_main');
		const dir = scratch();
		expect(main(['rotate', '--audit-dir', dir])).toBe(2);
		expect(readdirSync(dir)).toEqual(['audit.jsonl']);
	});

	test('runRotation: refused unless uid 0; rotate under the lock then verify (0); a tampered chain is 1 with BROKEN lines; a held lock refuses', async () => {
		const { runRotation } = await import('../src/audit_rotate_main');
		const { flockIo } = await import('../src/provision/flock');
		const dir = scratch();
		seed(dir);
		const lines: string[] = [];
		const deps = (uid: number | undefined) => ({
			uid,
			io: drillIo({ now: new Date('2026-12-06T00:00:00Z') }),
			lockOwner: { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 },
			out: (line: string) => lines.push(`out ${line}`),
			err: (line: string) => lines.push(`err ${line}`),
		});
		for (const uid of [1000, undefined]) {
			expect(runRotation(['rotate', '--audit-dir', dir], deps(uid))).toBe(2);
			expect(existsSync(join(dir, CHAIN_HEAD))).toBe(false);
		}
		expect(runRotation(['rotate', '--audit-dir', dir], deps(0))).toBe(0);
		expect(verifyChain(dir).segments).toBe(1);
		expect(lines.at(-1)).toBe('out [audit-rotate] chain: 1 segment(s), 0 pruned by declared retention — intact');
		// another rotation holds the lock: refused, nothing rotated
		const lock = flockIo();
		const fd = lock.openLockFile(join(dir, '.rotate.lock'), { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0, mode: 0o600, create: false });
		try {
			expect(lock.tryFlock(fd, 'ex')).toBe(true);
			expect(() => runRotation(['rotate', '--audit-dir', dir], deps(0))).toThrow(/is held — another rotation runs/);
		} finally {
			lock.unlock(fd);
		}
		// the newest segment tampered: verify is 1, the problem said
		chmodSync(join(dir, SEGMENT_DIR, segmentName(1)), 0o600);
		writeFileSync(join(dir, SEGMENT_DIR, segmentName(1)), Bun.gzipSync(Buffer.from('{"audit_chain":"seal","seq":1,"prev":null}\n')));
		lines.length = 0;
		expect(runRotation(['verify', '--audit-dir', dir], deps(0))).toBe(1);
		expect(lines[0]).toEndWith('— BROKEN');
		expect(lines[1]).toStartWith(`err [audit-rotate] BROKEN: ${CHAIN_HEAD}: names ${segmentName(1)}`);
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

	test('the units: a root oneshot running the fixed entry from its root-owned copy (RCY-100: never agent_dir, never the pinned Bun), writing the audit dir only; an hourly persistent timer; retention only when declared', async () => {
		const { derive } = await import('../src/provision/layout');
		const { unixDeclaration } = await import('./fixtures/provision_declaration');
		const { auditRotateCommand, auditRotateTimerBody, auditRotateUnitBody } = await import(
			'../src/provision/render/audit_rotate'
		);
		const keep = derive(unixDeclaration() as never);
		expect(auditRotateCommand(keep)).toBe(
			`${keep.auditRotatorDir}/bun --no-env-file --no-install --config=${keep.auditRotatorDir}/empty.bunfig.toml ` +
				`${keep.auditRotatorDir}/src/audit_rotate_main.ts rotate --audit-dir ${keep.state.audit}`,
		);
		const unit = auditRotateUnitBody(keep);
		for (const line of [
			'Type=oneshot',
			'User=root',
			'Environment=',
			'ProtectSystem=strict',
			`ReadWritePaths=${keep.state.audit}`,
			'NoNewPrivileges=yes',
			'RestrictAddressFamilies=AF_UNIX',
			'IPAddressDeny=any',
			'TimeoutStartSec=15min',
			`WorkingDirectory=${keep.auditRotatorDir}`,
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

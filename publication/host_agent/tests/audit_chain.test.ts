/**
 * THE AUDIT ROTATION DRILL (owner ruling 2026-12-06 #5): a REAL rotation on a scratch audit
 * directory — the real writer (audit.ts), real files, real gzip, real sha256, a second process
 * appending while the swap runs — then the chain verified, then every tamper red. Only the
 * attribute calls (chattr: root's) are recorded instead of run, and their order is asserted.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as nodeFs from 'node:fs';
import {
	appendFileSync,
	chmodSync,
	chownSync,
	closeSync,
	existsSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { audit, readAudit } from '../src/audit';
import { appendTrailLine, gateSeams, MAX_REOPENS } from '../src/audit_append';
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
import {
	type AncestryFs,
	AUDIT_DIR,
	bootPreflight,
	INSTANCE_MARKER,
	markerContent,
	STATE_SUBDIRS,
} from '../src/instance/roots';
import { AUDIT_ROTATOR_FILES } from '../src/provision/audit_rotator';
import { flockIo } from '../src/provision/flock';
import { trailContact } from '../src/provision/init/pair';
import { freshScratch } from './fixtures/instance';

const dirs: string[] = [];
const children: { kill(): void }[] = [];
afterEach(() => {
	for (const child of children.splice(0)) child.kill(); // a parked writer never outlives its test
	appendOnlyInodes.clear(); // an inode number the next test reuses must not read as flagged
	immutableInodes.clear();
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
 * The drill's model of the kernel's append-only and immutable rules, PER INODE (the flag follows the
 * inode across link and rename): Linux refuses chown/chmod on a +a inode with EPERM, and root too may not
 * unlink, rename or rename over one with either flag (asTheKernel). Shared across one test's runs (a
 * crash run, then the run that finishes it), keyed by device+inode.
 */
const appendOnlyInodes = new Set<string>();
const immutableInodes = new Set<string>();
const inodeKey = (path: string): string | null => {
	if (!existsSync(path)) return null;
	const st = statSync(path);
	return `${st.dev}:${st.ino}`;
};

/** `run` on a kernel that keeps its rule: unlink and rename of a flagged inode, and a rename over one, are EPERM. */
function asTheKernel<T>(run: () => T): T {
	const { unlinkSync: unlink, renameSync: rename } = { ...nodeFs };
	const refuseFlagged = (verb: string, path: string): void => {
		const key = inodeKey(path);
		if (key !== null && (appendOnlyInodes.has(key) || immutableInodes.has(key)))
			throw Object.assign(new Error(`EPERM: operation not permitted, ${verb} '${path}'`), { code: 'EPERM' });
	};
	const spies = [
		spyOn(nodeFs, 'unlinkSync').mockImplementation((path) => {
			refuseFlagged('unlink', String(path));
			unlink(path);
		}),
		spyOn(nodeFs, 'renameSync').mockImplementation((from, to) => {
			refuseFlagged('rename', String(from));
			refuseFlagged('rename over', String(to));
			rename(from, to);
		}),
	];
	try {
		return run();
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
}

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
			immutable: (path, on) => {
				const key = inodeKey(path);
				if (key !== null) on ? immutableInodes.add(key) : immutableInodes.delete(key);
				calls.push(`${on ? '+i' : '-i'} ${path.split('/').slice(-2).join('/')}`);
			},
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

/**
 * A CRASH, not a failure: the process dies at `step` — a throw there, and from then on every root
 * operation of the dead run throws too (its journal line aside), so nothing of it runs after: no
 * in-process repair (swapLive repairs a step that THROWS, the process alive — RCZ-047). The state
 * left is what a real crash leaves.
 */
function crashing<T extends ChainIo>(io: T, step: ChainStep): T {
	let dead = false;
	const alive =
		<A extends unknown[], R>(fn: (...args: A) => R) =>
		(...args: A): R => {
			if (dead) throw new Error('crashed: the process is gone');
			return fn(...args);
		};
	return {
		...io,
		attr: { appendOnly: alive(io.attr.appendOnly), immutable: alive(io.attr.immutable) },
		seize: alive(io.seize),
		sync: alive(io.sync),
		now: alive(io.now),
		settle: alive(io.settle),
		window(at: ChainStep) {
			if (at !== step) return;
			dead = true;
			throw new Error(`crash at ${at}`);
		},
	};
}

const live = (dir: string): string => join(dir, 'audit.jsonl');
const base =(dir: string): string => dir.split('/').at(-1) as string;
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

const line = (ts: string, action: string) => `${JSON.stringify({ ts, action })}\n`;

/** Three sealed segments, m01 to m03, each from a trail that was APPENDED to, as the agent does. */
function threeMonths(dir: string): { now: Date } {
	const clock = { now: new Date('2026-01-15T00:00:00Z') };
	for (const month of ['01', '02', '03']) {
		appendFileSync(live(dir), line(`2025-${month}-01T00:00:00.000Z`, `m${month}`));
		clock.now = new Date(`2026-${month}-15T00:00:00Z`);
		rotateAudit(dir, drillIo(clock));
	}
	return clock;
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
			rotateAudit(dir, crashing(drillIo(now), 'renamed')),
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
		'unsealing',
	];
	for (const crash of STEPS) {
		test(`a crash at '${crash}' is finished by the next run: one segment, sealed once, +a re-asserted`, () => {
			const dir = scratch();
			seed(dir);
			const now = { now: new Date('2026-12-06T00:00:00Z') };
			expect(() =>
				rotateAudit(dir, crashing(drillIo(now), crash)),
			).toThrow(`crash at ${crash}`);
			const io = drillIo(now);
			asTheKernel(() => rotateAudit(dir, io)); // RDA-1713: the segment a crash at 'sealed' left is immutable
			expect(io.calls).toContain(`+a ${base(dir)}/audit.jsonl`);
			expect(verifyChain(dir)).toEqual({ ok: true, segments: 1, pruned: 0, problems: [] });
			expect(sealed(dir, 1).body).toBe(
				`${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', action: 'seed' })}\n`,
			);
			expect(existsSync(join(dir, SEALING_NAME)) || existsSync(join(dir, NEXT_NAME))).toBe(false);
			expect(readFileSync(live(dir), 'utf8')).toBe(startLine(2, now.now, segmentName(1)));
			// and a third run changes nothing
			asTheKernel(() => rotateAudit(dir, drillIo(now)));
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
			rotateAudit(dir, crashing(drillIo({ now: crashedAt }), 'linked')),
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
		const clock = threeMonths(dir);
		clock.now = new Date('2030-01-01T00:00:00Z');
		rotateAudit(dir, drillIo(clock)); // no retention declared: nothing goes
		expect(readdirSync(join(dir, SEGMENT_DIR)).filter((n) => n.endsWith('.gz')).length).toBe(3);
		clock.now = addMonths(new Date('2026-02-15T00:00:00Z'), 24);
		const io = drillIo(clock);
		asTheKernel(() => rotateAudit(dir, io, 24));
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
		threeMonths(dir);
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
			expect.stringMatching(/^audit\.jsonl: has a START line that continues seq 2/),
		]);
	});

	test('RDA-1425: chain.head deleted, or put back from an older backup: BROKEN, no rotation, and no sealed segment touched', async () => {
		const states: readonly [string, (dir: string, older: string) => void, RegExp][] = [
			['deleted', dir => unlinkSync(join(dir, CHAIN_HEAD)), /^chain\.head: missing, but segments\/audit\.000001\.jsonl\.gz is sealed/],
			// the segments went with it: the trail still says a month was sealed
			['deleted with every segment', dir => {
				unlinkSync(join(dir, CHAIN_HEAD));
				rmSync(join(dir, SEGMENT_DIR), { recursive: true, force: true });
			}, /^chain\.head: missing, but the trail continues audit\.000003\.jsonl\.gz/],
			['put back old', (dir, older) => {
				unlinkSync(join(dir, CHAIN_HEAD));
				writeFileSync(join(dir, CHAIN_HEAD), older);
			}, /beyond chain\.head \(seq 2\)$/],
		];
		for (const [how, damage, says] of states) {
			const dir = await chained();
			const { name, sha256: digest } = JSON.parse(gunzipSync(readFileSync(seg(dir, 3))).toString('utf8').split('\n')[0] ?? '').prev;
			damage(dir, JSON.stringify({ seq: 2, name, sha256: digest, sealed_at: '2026-02-15T00:00:00.000Z' }));
			const segments = (): [string, string][] =>
				existsSync(join(dir, SEGMENT_DIR))
					? readdirSync(join(dir, SEGMENT_DIR)).sort().map(file => [file, sha256(readFileSync(join(dir, SEGMENT_DIR, file)))])
					: [];
			const before = { segments: segments(), trail: readFileSync(live(dir), 'utf8') };
			expect([how, verifyChain(dir).ok]).toEqual([how, false]);
			expect(verifyChain(dir).problems).toContainEqual(expect.stringMatching(says));
			// a month later, twice: refused each time, everything where it was, the live file +a
			for (const now of ['2026-05-01T00:00:00Z', '2026-06-05T00:00:00Z']) {
				const io = drillIo({ now: new Date(now) });
				expect(() => rotateAudit(dir, io)).toThrow(/nothing is rotated or sealed until chain\.head is put back/);
				expect(io.calls.filter(call => call.startsWith('-'))).toEqual([]);
			}
			expect({ segments: segments(), trail: readFileSync(live(dir), 'utf8') }).toEqual(before);
		}
	});

	test('RDA-1425: chain.head written again as the operations guide says: intact with the segments, and BROKEN but rotating again without them', async () => {
		const head = (digest: string) => `{"seq":3,"name":"${segmentName(3)}","sha256":"${digest}","sealed_at":"2026-05-01T00:00:00Z"}\n`;
		const rebuilt = await chained();
		unlinkSync(join(rebuilt, CHAIN_HEAD));
		writeFileSync(join(rebuilt, CHAIN_HEAD), head(sha256(readFileSync(seg(rebuilt, 3)))));
		expect(verifyChain(rebuilt).problems).toEqual([]);

		const gone = await chained();
		expect(readFileSync(live(gone), 'utf8').split('\n')[0]).toContain(`"after":"${segmentName(3)}"`);
		unlinkSync(join(gone, CHAIN_HEAD));
		rmSync(join(gone, SEGMENT_DIR), { recursive: true, force: true });
		writeFileSync(join(gone, CHAIN_HEAD), head('lost'));
		appendFileSync(live(gone), line('2026-05-01T00:00:00.000Z', 'after-the-loss'));
		expect(rotateAudit(gone, drillIo({ now: new Date('2026-07-01T00:00:00Z') }))?.name).toBe(segmentName(4));
		expect(verifyChain(gone).problems).toContain(`${segmentName(1)}: missing (no segment, no tombstone)`);
	});

	test('RDA-1425: a segment whose write was cut (its temp left behind) is no lost head: the next run seals it', () => {
		for (const sealedBefore of [0, 1]) {
			const dir = scratch();
			seed(dir);
			if (sealedBefore === 1) {
				rotateAudit(dir, drillIo({ now: new Date('2026-03-01T00:00:00Z') }));
				appendFileSync(live(dir), line('2026-03-02T00:00:00.000Z', 'later'));
			}
			const now = { now: new Date('2026-05-01T00:00:00Z') };
			expect(() => rotateAudit(dir, crashing(drillIo(now), 'renamed'))).toThrow('crash at renamed');
			mkdirSync(join(dir, SEGMENT_DIR), { recursive: true });
			writeFileSync(`${seg(dir, sealedBefore + 1)}.tmp`, 'cut');
			rotateAudit(dir, drillIo(now));
			expect(verifyChain(dir)).toEqual({ ok: true, segments: sealedBefore + 1, pruned: 0, problems: [] });
			expect(readdirSync(join(dir, SEGMENT_DIR)).filter(file => file.endsWith('.tmp'))).toEqual([]);
		}
	});

	test('RDA-1425: a set-aside trail never replaces a segment sealed with other entries', async () => {
		const dir = scratch();
		seed(dir);
		rotateAudit(dir, drillIo({ now: new Date('2026-03-01T00:00:00Z') }));
		const first = sha256(readFileSync(seg(dir, 1)));
		unlinkSync(join(dir, CHAIN_HEAD));
		writeFileSync(join(dir, SEALING_NAME), line('2026-04-01T00:00:00.000Z', 'other'));
		const io = drillIo({ now: new Date('2026-05-01T00:00:00Z') });
		expect(() => rotateAudit(dir, io)).toThrow(/is already sealed with other entries — refused to replace it/);
		expect(io.calls.filter(call => call.startsWith('-i'))).toEqual([]);
		expect(sha256(readFileSync(seg(dir, 1)))).toBe(first);
		expect(existsSync(join(dir, SEALING_NAME))).toBe(true);
	});

	test('the LIVE trail deleted, emptied, cut inside its START, or without it: BROKEN, and still BROKEN once it is sealed', async () => {
		const gone = await chained();
		unlinkSync(live(gone));
		expect(verifyChain(gone)).toMatchObject({ ok: false, problems: [expect.stringMatching(/^audit\.jsonl: missing, chain\.head is seq 3/)] });
		const later = line('2026-03-20T00:00:00.000Z', 'after-the-loss');
		for (const text of ['', '{"audit_chain":"sta', later]) {
			const dir = await chained();
			writeFileSync(live(dir), text);
			const problems = verifyChain(dir).problems;
			expect({ text, problems }).toEqual({
				text,
				problems: [expect.stringMatching(/^audit\.jsonl: has no START line, chain\.head is seq 3/)],
			});
		}
		const wrongSeq = startLine(3, new Date('2026-02-15T00:00:00Z'), segmentName(2));
		for (const [text, says] of [
			[later, /^audit\.000004\.jsonl\.gz: sealed from a trail that has no START line/],
			[`${wrongSeq}${later}`, /^audit\.000004\.jsonl\.gz: sealed from a trail that has a START line that continues seq 2/],
		] as const) {
			const dir = await chained();
			writeFileSync(live(dir), text);
			rotateAudit(dir, drillIo({ now: new Date('2026-05-01T00:00:00Z') }));
			expect(sealed(dir, 4).body).toBe(text); // no entry is thrown away for it
			expect(verifyChain(dir)).toMatchObject({ ok: false, segments: 4, problems: [expect.stringMatching(says)] });
			// a healthy month after it: the same one break, no cascade
			appendFileSync(live(dir), line('2026-05-02T00:00:00.000Z', 'm05'));
			rotateAudit(dir, drillIo({ now: new Date('2026-06-05T00:00:00Z') }));
			expect(verifyChain(dir)).toMatchObject({ segments: 5, problems: [expect.stringMatching(says)] });
		}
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
			rootUid: process.getuid?.() ?? 0, // the scratch tree is the drill's own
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

/** The fs modules a by-path mode or owner change comes from. */
const FS_MODULE = /^(?:node:)?fs(?:\/promises)?$/;

/** The named imports of an import clause `{ a, b as c, type d }` — the IMPORTED names. */
function importedNames(clause: string): string[] {
	const braces = /\{([\s\S]*)\}/.exec(clause)?.[1] ?? '';
	return braces
		.split(',')
		.map((spec) => spec.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]?.trim() ?? '')
		.filter((name) => name !== '');
}

/**
 * Every way `code` could change a mode or owner BY PATH (RCZ-052): a chown/chmod/lchown/lchmod
 * import from fs or fs/promises whatever its local name, a namespace or default fs import (any
 * member), a dynamic fs load, a spawned `chown`/`chmod` argv or shell template. Comments stripped.
 */
function byPathModeChanges(source: string): string[] {
	const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
	return [...fsImportFindings(code), ...spawnFindings(code)];
}

/**
 * The fs names the rotator closure may import — an ALLOW-LIST (review r5): every other name,
 * whatever it is (`promises`, `default`, a new by-path door), is a finding until judged and added.
 * None changes an EXISTING path's mode or owner: creation calls (mkdirSync, mkdtempSync, openSync
 * O_EXCL) and the descriptor calls (fchmodSync, fchownSync) only.
 */
const FS_ALLOWED = new Set([
	'closeSync', 'constants', 'existsSync', 'fchmodSync', 'fchownSync', 'fstatSync', 'fsyncSync', 'linkSync',
	'lstatSync', 'mkdirSync', 'mkdtempSync', 'openSync', 'readdirSync', 'readFileSync', 'readSync',
	'realpathSync', 'renameSync', 'rmSync', 'statSync', 'symlinkSync', 'unlinkSync', 'writeFileSync', 'writeSync',
]);

/** The fs imports outside the allow-list, a namespace/default import, or a dynamic fs load. */
function fsImportFindings(code: string): string[] {
	const found: string[] = [];
	for (const [, clause = '', module = ''] of code.matchAll(/\bimport\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g)) {
		if (!FS_MODULE.test(module)) continue;
		if (!clause.trim().startsWith('{')) found.push(`a namespace/default import of ${module}`);
		found.push(...importedNames(clause).filter((name) => !FS_ALLOWED.has(name)).map((name) => `imports ${name} from ${module}`));
	}
	if (/\b(?:require|import)\s*\(\s*['"](?:node:)?fs\b/.test(code)) found.push('loads fs dynamically');
	return found;
}

/** A spawned `chown`/`chmod` argv (bare or absolute) or a shell template running one. */
function spawnFindings(code: string): string[] {
	const found = [...code.matchAll(/['"`](?:[\w./-]*\/)?(chown|chmod)['"`]/g)].map((m) => `spawns ${m[1]}`);
	if (/\$`[^`]*\b(?:chown|chmod)\b/.test(code)) found.push('a shell chown/chmod');
	return found;
}

/**
 * RCZ-052: root's rotator acts by NAME in a directory that, in the home layout, sits under a site's
 * home. It refuses — before its first operation — a directory another account can move, and it
 * changes modes and owners only on descriptors.
 */
describe("RCZ-052: root never acts in an audit directory another account controls", () => {
	const uid = process.getuid?.() ?? 0;
	function rotationDeps(rootUid: number, io: ChainIo & { calls: string[] }, lines: string[], ancestryFs?: AncestryFs) {
		return {
			uid: 0,
			rootUid,
			...(ancestryFs === undefined ? {} : { ancestryFs }),
			io,
			lockOwner: { uid, gid: process.getgid?.() ?? 0 },
			out: (line: string) => lines.push(`out ${line}`),
			err: (line: string) => lines.push(`err ${line}`),
		};
	}
	/** A due trail in `<parent>/audit`, the parent a directory THIS (non-root) account owns. */
	function underOwnParent(): string {
		const parent = scratch();
		const dir = join(parent, 'audit');
		mkdirSync(dir, { mode: 0o755 });
		chmodSync(dir, 0o755);
		writeFileSync(live(dir), `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', action: 'seed' })}\n`, { mode: 0o600 });
		return dir;
	}

	test.if(uid !== 0)('a non-root uid owns the parent (the real filesystem): both verbs refuse (2) before their first operation', async () => {
		const { runRotation } = await import('../src/audit_rotate_main');
		const dir = underOwnParent();
		for (const verb of ['rotate', 'verify']) {
			const io = drillIo({ now: new Date('2026-12-06T00:00:00Z') });
			const lines: string[] = [];
			expect(runRotation([verb, '--audit-dir', dir], rotationDeps(0, io, lines))).toBe(2);
			expect(lines.join('\n')).toContain(`is owned by uid ${uid}, not root`);
			expect(io.calls).toEqual([]); // no chattr, no seize, no sync
			expect(readdirSync(dir)).toEqual(['audit.jsonl']); // no lock file, no capture, no next file
		}
	});

	test('the injected ancestry: a non-root owner of the parent, a symlinked or group-writable audit dir — refused untouched; a root-owned chain runs', async () => {
		const { runRotation, auditDirProblem } = await import('../src/audit_rotate_main');
		const dir = underOwnParent();
		const parent = join(dir, '..');
		const asRoot = (override: (path: string) => Partial<{ uid: number; mode: number; link: boolean }> | null): AncestryFs => ({
			realpath: (path) => path,
			lstat: (path) => {
				const real = lstatSync(path);
				const over = override(path) ?? {};
				return {
					uid: over.uid ?? 0,
					mode: over.mode ?? real.mode,
					isSymbolicLink: () => over.link ?? real.isSymbolicLink(),
				};
			},
		});
		const cases: Array<[string, AncestryFs, RegExp]> = [
			['parent owned by uid 1001', asRoot((p) => (p === dirname(dir) ? { uid: 1001 } : null)), /is owned by uid 1001, not root/],
			['the audit dir a symlink', asRoot((p) => (p === dir ? { link: true } : null)), /is not a directory/],
			['the audit dir group-writable', asRoot((p) => (p === dir ? { mode: lstatSync(dir).mode | 0o020 } : null)), /group- or world-writable/],
			['the audit dir owned by uid 1001', asRoot((p) => (p === dir ? { uid: 1001 } : null)), /is owned by uid 1001/],
		];
		for (const [what, fs, why] of cases) {
			const io = drillIo({ now: new Date('2026-12-06T00:00:00Z') });
			const lines: string[] = [];
			expect([what, runRotation(['rotate', '--audit-dir', dir], rotationDeps(0, io, lines, fs))]).toEqual([what, 2]);
			expect(lines.join('\n')).toMatch(why);
			expect(io.calls).toEqual([]);
			expect(readdirSync(dir)).toEqual(['audit.jsonl']);
		}
		expect(existsSync(parent)).toBe(true);
		// the same tree, every entry root's: it runs (0) and seals
		expect(auditDirProblem(dir, 0, asRoot(() => null))).toBeNull();
		const lines: string[] = [];
		expect(runRotation(['rotate', '--audit-dir', dir], rotationDeps(0, drillIo({ now: new Date('2026-12-06T00:00:00Z') }), lines, asRoot(() => null)))).toBe(0);
		expect(verifyChain(dir).segments).toBe(1);
	});

	// review (S3): the census JUDGES THE IMPORT, not a call spelling — an aliased import
	// (`chmodSync as setMode`), a namespace or default import of fs, a dynamic load, or a spawned
	// `chown`/`chmod` argv all change a mode or owner by path however the call is spelled.
	// review r3/r5: the census reads the rotator's WHOLE closure (AUDIT_ROTATOR_FILES, derived — a
	// helper module cannot bypass it), not a hand list, against an fs ALLOW-LIST. ONE named
	// exemption: flock.ts's mkdirExact (chownSync/chmodSync right after its own mkdirSync), the
	// provisioner's directory maker, reached only through lock.ts ensureInitDirs /
	// acquireInstanceLockSync. That the rotator never reaches it is proved by OUTCOME (the next
	// test: every rotator path runs with by-path chown/chmod spied, none called); the spelling
	// check below is only its backstop, over every closure file but flock.ts and lock.ts.
	test('census: no chown/chmod BY PATH in the rotator closure (AUDIT_ROTATOR_FILES) — descriptors only; a planted alias and a spawned argv are red', () => {
		const FLOCK_EXEMPT = ['imports chmodSync from node:fs', 'imports chownSync from node:fs'];
		for (const file of AUDIT_ROTATOR_FILES) {
			const code = readFileSync(join(import.meta.dir, '..', file), 'utf8');
			expect([file, byPathModeChanges(code)]).toEqual([file, file === 'src/provision/flock.ts' ? FLOCK_EXEMPT : []]);
		}
		const flock = readFileSync(join(import.meta.dir, '..', 'src/provision/flock.ts'), 'utf8');
		const mkdirExact = /function mkdirExact\([^)]*\)[^{]*\{([\s\S]*?)\n\}/.exec(flock)?.[1] ?? '';
		for (const call of [/\bchownSync\(/g, /\bchmodSync\(/g]) {
			const count = (text: string) => text.match(call)?.length ?? 0;
			expect([call.source, count(flock), count(mkdirExact)]).toEqual([call.source, 1, 1]);
		}
		for (const file of AUDIT_ROTATOR_FILES.filter((f) => f !== 'src/provision/flock.ts' && f !== 'src/provision/lock.ts')) {
			const code = readFileSync(join(import.meta.dir, '..', file), 'utf8');
			expect([file, /\.mkdir\s*\(|\bensureInitDirs\b|\bacquireInstanceLock(?:Sync)?\b/.test(code)]).toEqual([file, false]);
		}
		for (const file of ['src/audit_chain.ts', 'src/audit_rotate_main.ts'])
			expect(readFileSync(join(import.meta.dir, '..', file), 'utf8')).toMatch(/\bfchmodSync\(/);
		// planted (each red): the old spelling, an alias, a promises alias, a namespace, a default,
		// a dynamic load, a spawned argv, a shell template
		const planted = [
			"import { chownSync, chmodSync } from 'node:fs';",
			"import { closeSync, chmodSync as setMode } from 'node:fs';\nsetMode(p, 0o400);",
			"import { lchown as own } from 'fs/promises';",
			"import { promises as fsp } from 'node:fs';\nawait fsp.chmod(path, 0o400);",
			"import { default as fs } from 'node:fs';\nfs.chownSync(path, 0, 0);",
			"import { closeSync, utimesSync } from 'node:fs';",
			"import * as fs from 'node:fs';",
			"import fs, { openSync } from 'fs';",
			"const fs = require('node:fs');",
			"Bun.spawnSync(['chown', '0:0', path]);",
			"Bun.spawnSync(['/usr/bin/chmod', '0400', path]);",
			'await $`chmod 0400 ${path}`;',
		];
		for (const code of planted) expect([code, byPathModeChanges(code).length > 0]).toEqual([code, true]);
		// and what the rotator legitimately writes is not
		expect(byPathModeChanges("import { closeSync, constants as FS, fchmodSync, fchownSync } from 'node:fs';")).toEqual([]);
	});

	// review r5: the OUTCOME of "root never changes a mode or owner BY PATH" over every path the
	// rotator runs — rotate + verify through the entry, a crash at every step and its recovery, a
	// repaired failure, a refused recovery — with chown/chmod/lchown/lchmod (sync and promises)
	// spied: none is ever called. A by-path helper anywhere in the closure (flock.ts mkdirExact
	// through lock.ts included) is red here whatever its spelling. The seize stand-in acts on a
	// descriptor like ROOT_IO's (fchmod; fchown needs root).
	test('OUTCOME: no chown/chmod by path on any rotator path (entry rotate+verify, every crash and recovery, a repaired failure, a refused recovery)', async () => {
		const { runRotation } = await import('../src/audit_rotate_main');
		const now = { now: new Date('2026-12-06T00:00:00Z') };
		const fdIo = () => {
			const io = drillIo(now);
			return {
				...io,
				seize: (path: string) => {
					const fd = nodeFs.openSync(path, nodeFs.constants.O_RDONLY | nodeFs.constants.O_NOFOLLOW);
					try {
						nodeFs.fchmodSync(fd, 0o400);
					} finally {
						nodeFs.closeSync(fd);
					}
				},
			};
		};
		const entry = (dir: string) =>
			runRotation(['rotate', '--audit-dir', dir], {
				uid: 0,
				rootUid: uid,
				io: fdIo(),
				lockOwner: { uid, gid: process.getgid?.() ?? 0 },
				out: () => {},
				err: () => {},
			});
		const seeded = () => {
			const dir = scratch();
			nodeFs.chmodSync(dir, 0o755);
			seed(dir);
			return dir;
		};
		const STEPS: ChainStep[] = ['locked', 'captured', 'append-off', 'linked', 'renamed', 'swapped', 'segment', 'sealed', 'head', 'unsealing'];
		const dirsFor = { plain: seeded(), crashes: STEPS.map(seeded), repaired: seeded(), refused: seeded() };
		const byPath: string[] = [];
		const spies = [
			...(['chownSync', 'chmodSync', 'lchownSync', 'lchmodSync'] as const).map((name) =>
				spyOn(nodeFs, name).mockImplementation(((path: unknown) => {
					byPath.push(`${name} ${String(path)}`);
				}) as never),
			),
			...(['chown', 'chmod', 'lchown', 'lchmod'] as const).map((name) =>
				spyOn(nodeFs.promises, name).mockImplementation((async (path: unknown) => {
					byPath.push(`promises.${name} ${String(path)}`);
				}) as never),
			),
		];
		try {
			expect(entry(dirsFor.plain)).toBe(0);
			STEPS.forEach((step, i) => {
				const dir = dirsFor.crashes[i] as string;
				expect(() => rotateAudit(dir, crashing(fdIo(), step))).toThrow(`crash at ${step}`);
				expect([step, entry(dir)]).toEqual([step, 0]);
			});
			expect(() =>
				rotateAudit(dirsFor.repaired, {
					...fdIo(),
					window(step: ChainStep) {
						if (step === 'renamed') throw new Error('failed at renamed');
					},
				}),
			).toThrow('failed at renamed');
			expect(entry(dirsFor.repaired)).toBe(0);
			expect(() => rotateAudit(dirsFor.refused, crashing(fdIo(), 'append-off'))).toThrow('crash at append-off');
			nodeFs.truncateSync(live(dirsFor.refused), 0);
			expect(entry(dirsFor.refused)).toBe(1);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
		expect(byPath).toEqual([]);
	});

	// review (S3): the OUTCOME of RCZ-052 on the production seize — a symlink planted at the
	// set-aside name is refused (O_NOFOLLOW → ELOOP), its target untouched; without O_NOFOLLOW the
	// open follows it and the error is the chown's EPERM on the target (red).
	test.if(uid !== 0)('ROOT_IO.seize on a symlink refuses ELOOP — the target keeps its mode and owner (skipped as root: the victim\'s owner change needs a non-root runner)', async () => {
		const { ROOT_IO } = await import('../src/audit_rotate_main');
		const dir = scratch();
		const victim = join(dir, 'victim');
		writeFileSync(victim, 'untouched\n', { mode: 0o644 });
		chmodSync(victim, 0o644);
		const link = join(dir, SEALING_NAME);
		symlinkSync(victim, link);
		const before = lstatSync(victim);
		let code: string | undefined;
		try {
			ROOT_IO.seize(link);
		} catch (error) {
			code = (error as NodeJS.ErrnoException).code;
		}
		expect(code).toBe('ELOOP');
		const after = lstatSync(victim);
		expect([after.mode & 0o7777, after.uid, after.gid]).toEqual([0o644, before.uid, before.gid]);
		expect(readFileSync(victim, 'utf8')).toBe('untouched\n');
	});

	// review r3: the OUTCOME of prepareNext's descriptor-only owner/mode (RCZ-052): a symlink swapped
	// in for `.next.jsonl` between its O_EXCL open and the owner/mode change (io.now() stamps the
	// START in between) is never followed — the victim keeps its mode, owner and bytes, whatever the
	// rotation does after. A by-path chmod/chown after the close follows it (red).
	test("prepareNext: a symlink swapped in for '.next.jsonl' before its owner/mode change is never followed", () => {
		const dir = scratch();
		seed(dir);
		const victim = join(dir, '..', `${base(dir)}-next-victim`);
		writeFileSync(victim, 'untouched\n', { mode: 0o644 });
		chmodSync(victim, 0o644);
		dirs.push(victim);
		const before = lstatSync(victim);
		const io = drillIo({ now: new Date('2026-12-06T00:00:00Z') });
		let swapped = false;
		try {
			rotateAudit(dir, {
				...io,
				now() {
					const next = join(dir, NEXT_NAME);
					if (!swapped && existsSync(next) && !existsSync(join(dir, SEALING_NAME))) {
						swapped = true;
						renameSync(next, join(dir, 'next-aside'));
						symlinkSync(victim, next);
					}
					return io.now();
				},
			});
		} catch {
			// whatever the rotation does with a swapped name: only the victim is judged
		}
		expect(swapped).toBe(true);
		const after = lstatSync(victim);
		expect([after.mode & 0o7777, after.uid, after.gid]).toEqual([0o644, before.uid, before.gid]);
		expect(readFileSync(victim, 'utf8')).toBe('untouched\n');
	});

	test('a stale root temp beside chain.head (a symlink planted or a crash left) is replaced, never followed', () => {
		const dir = scratch();
		seed(dir);
		const victim = join(dir, '..', `${base(dir)}-victim`);
		writeFileSync(victim, 'untouched\n', { mode: 0o644 });
		dirs.push(victim);
		symlinkSync(victim, join(dir, `${CHAIN_HEAD}.tmp`));
		rotateAudit(dir, drillIo({ now: new Date('2026-12-06T00:00:00Z') }));
		expect(verifyChain(dir).ok).toBe(true);
		expect(readFileSync(victim, 'utf8')).toBe('untouched\n');
		expect(lstatSync(victim).mode & 0o777).toBe(0o644);
		expect(lstatSync(join(dir, CHAIN_HEAD)).mode & 0o777).toBe(0o444);
	});
});

/**
 * RCZ-047: the NEW live inode is the agent's and cannot be +a before its chown. audit/ is closed
 * (0700) from before it exists until it is +a, so no other account can name it — no descriptor on
 * it can predate +a (Linux checks append-only only at open/F_SETFL). An append waits the window out.
 */
describe('RCZ-047: the directory is closed around the new live inode', () => {
	const modeOf = (dir: string): number => statSync(dir).mode & 0o777;

	// review (S2): the mode is SAMPLED where the agent could act — at the BIRTH of the next file
	// (prepareNext stamps its START through io.now() once the O_EXCL inode exists) and at the seize
	// and +a of the set-aside inode — not only at the window steps, which a reordered close (after
	// prepareNext) or reopen (before protectSealing) leaves unchanged.
	test('closed (no search for any other account) from before the next file exists until it is +a; open again at the lock release', () => {
		const dir = scratch();
		chmodSync(dir, 0o755);
		seed(dir);
		const seen: string[] = [];
		const at = (what: string) => seen.push(`${what} @ ${modeOf(dir).toString(8)}`);
		const sealing = join(dir, SEALING_NAME);
		const io = drillIo({ now: new Date('2026-12-06T00:00:00Z') });
		rotateAudit(dir, {
			...io,
			attr: {
				...io.attr,
				appendOnly(path, on) {
					// the +a on the NEW live inode, and on the set-aside one, land while it is still closed
					if (on && path === live(dir) && existsSync(sealing)) at('+a new live');
					if (on && path === sealing) at('+a sealing');
					io.attr.appendOnly(path, on);
				},
			},
			seize(path) {
				at('seize sealing');
				io.seize(path);
			},
			now() {
				if (existsSync(join(dir, NEXT_NAME)) && !existsSync(sealing)) at('next born');
				return io.now();
			},
			window(step: ChainStep) {
				at(step);
			},
		});
		expect(seen).toEqual([
			'locked @ 755',
			'captured @ 755',
			'next born @ 700',
			'append-off @ 700',
			'linked @ 700',
			'renamed @ 700',
			'+a new live @ 700',
			'seize sealing @ 700',
			'+a sealing @ 700',
			'swapped @ 755',
			'segment @ 755',
			'sealed @ 755',
			'head @ 755',
			'unsealing @ 755',
		]);
		expect(lstatSync(live(dir)).mode & 0o777).toBe(0o600);
	});

	for (const crash of ['append-off', 'linked', 'renamed'] as const) {
		test(`a crash at '${crash}' leaves it closed; the next run reopens it only after +a on the live file`, () => {
			const dir = scratch();
			chmodSync(dir, 0o755);
			seed(dir);
			const now = { now: new Date('2026-12-06T00:00:00Z') };
			expect(() =>
				rotateAudit(dir, crashing(drillIo(now), crash)),
			).toThrow(`crash at ${crash}`);
			expect(modeOf(dir)).toBe(0o700);
			const order: string[] = [];
			const io = drillIo(now);
			rotateAudit(dir, {
				...io,
				attr: {
					...io.attr,
					appendOnly(path, on) {
						if (on && path === live(dir)) order.push(`+a live @ ${modeOf(dir).toString(8)}`);
						io.attr.appendOnly(path, on);
					},
				},
			});
			expect(order[0]).toBe('+a live @ 700');
			expect(modeOf(dir)).toBe(0o755);
			expect(verifyChain(dir)).toEqual({ ok: true, segments: 1, pruned: 0, problems: [] });
		});
	}

	// review (S3): a step that THROWS — a failed chattr, link, rename or seize; the process alive —
	// is not a crash: left closed, audit/ would be 0700 until the next hourly run and every agent
	// append would wait its whole deadline and fail. Repaired at once, the failure still thrown.
	for (const fail of ['append-off', 'linked', 'renamed'] as const) {
		test(`a swap step that THROWS at '${fail}' is repaired at once: live +a, set-aside inode seized, no ready file, then 0755 — and still thrown`, () => {
			const dir = scratch();
			chmodSync(dir, 0o755);
			seed(dir);
			const now = { now: new Date('2026-12-06T00:00:00Z') };
			const io = drillIo(now);
			const said: string[] = [];
			let reopenedAt = -1;
			// review r5 (S2): the directory's mode SAMPLED at every repair act — +a live, seize and +a
			// of the set-aside inode — and at the repair's last word: every act at 700, the reopen after
			const repairModes: string[] = [];
			let failed = false;
			const sample = (what: string) => {
				if (failed) repairModes.push(`${what} @ ${modeOf(dir).toString(8)}`);
			};
			const realUnlink = nodeFs.unlinkSync;
			const unlinkSpy = spyOn(nodeFs, 'unlinkSync').mockImplementation((path) => {
				if (String(path) === join(dir, NEXT_NAME)) sample('unlink next'); // the agent-owned ready file
				realUnlink(path);
			});
			try {
				expect(() =>
					rotateAudit(dir, {
						...io,
						attr: {
							...io.attr,
							appendOnly(path, on) {
								if (on) sample(`+a ${path === live(dir) ? 'live' : 'sealing'}`);
								io.attr.appendOnly(path, on);
							},
						},
						seize(path) {
							sample('seize sealing');
							io.seize(path);
						},
						say: (line) => {
							said.push(line);
							if (line.includes('repaired')) {
								reopenedAt = io.calls.length;
								sample('repaired');
							}
						},
						window(step: ChainStep) {
							if (step !== fail) return;
							failed = true;
							throw new Error(`failed at ${step}`);
						},
					}),
				).toThrow(`failed at ${fail}`);
			} finally {
				unlinkSpy.mockRestore();
			}
			expect(repairModes).toEqual([
				'+a live @ 700',
				...(fail === 'renamed' ? ['seize sealing @ 700', '+a sealing @ 700'] : []),
				'unlink next @ 700',
				'repaired @ 755',
			]);
			expect(modeOf(dir)).toBe(0o755);
			expect(existsSync(join(dir, NEXT_NAME))).toBe(false);
			// +a on the live file AFTER its -a, before the directory reopened
			const off = io.calls.lastIndexOf(`-a ${base(dir)}/audit.jsonl`);
			expect(io.calls.slice(off + 1, reopenedAt)).toContain(`+a ${base(dir)}/audit.jsonl`);
			if (fail === 'renamed') {
				expect(io.calls.slice(off + 1, reopenedAt)).toContain(`seize ${base(dir)}/${SEALING_NAME}`);
				expect(io.calls.slice(off + 1, reopenedAt)).toContain(`+a ${base(dir)}/${SEALING_NAME}`);
			}
			expect(said.join('\n')).toContain('the failed swap was repaired');
			rotateAudit(dir, drillIo(now)); // and the next run finishes it
			expect(verifyChain(dir)).toEqual({ ok: true, segments: 1, pruned: 0, problems: [] });
			expect(sealed(dir, 1).body).toBe(`${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', action: 'seed' })}\n`);
		});
	}

	// final review (S2): the kernel refuses to UNLINK a name of an append-only inode (may_delete,
	// EPERM). A throw between the link and the rename is repaired with +a on the live inode — which
	// the sealing name still shares — so the next run's undo must clear +a (in a closed directory)
	// before its unlink, or every later run fails there for good. The drill models that EPERM.
	for (const fail of ['locked', 'captured', 'append-off', 'linked', 'renamed', 'swapped'] as const) {
		test(`a swap that THROWS at '${fail}', repaired, then the next run (unlink of an append-only inode refused, as the kernel does): the rotation completes`, () => {
			const dir = scratch();
			chmodSync(dir, 0o755);
			seed(dir);
			const now = { now: new Date('2026-12-06T00:00:00Z') };
			asTheKernel(() => {
				expect(() =>
					rotateAudit(dir, {
						...drillIo(now),
						window(step: ChainStep) {
							if (step === fail) throw new Error(`failed at ${step}`);
						},
					}),
				).toThrow(`failed at ${fail}`);
				expect(modeOf(dir)).toBe(0o755);
				const io = drillIo(now);
				const offAt: string[] = [];
				rotateAudit(dir, {
					...io,
					attr: {
						...io.attr,
						appendOnly(path, on) {
							if (!on && path === live(dir)) offAt.push(modeOf(dir).toString(8)); // RCZ-047: -a only while closed
							io.attr.appendOnly(path, on);
						},
					},
				});
				expect(offAt.filter((mode) => mode !== '700')).toEqual([]);
			});
			expect(verifyChain(dir)).toEqual({ ok: true, segments: 1, pruned: 0, problems: [] });
			expect(sealed(dir, 1).body).toBe(`${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', action: 'seed' })}\n`);
			expect(existsSync(join(dir, SEALING_NAME)) || existsSync(join(dir, NEXT_NAME))).toBe(false);
			expect(modeOf(dir)).toBe(0o755);
			expect(appendOnlyInodes.has(inodeKey(live(dir)) as string)).toBe(true);
		});
	}

	test("a throw whose repair's +a fails too: the directory stays CLOSED (never open over a writable trail), the swap's failure is thrown, the next run reopens it", () => {
		const dir = scratch();
		chmodSync(dir, 0o755);
		seed(dir);
		const now = { now: new Date('2026-12-06T00:00:00Z') };
		const io = drillIo(now);
		const said: string[] = [];
		let failed = false;
		expect(() =>
			rotateAudit(dir, {
				...io,
				attr: {
					...io.attr,
					appendOnly(path, on) {
						if (failed && on) throw new Error('chattr +a failed');
						io.attr.appendOnly(path, on);
					},
				},
				say: (line) => said.push(line),
				window(step: ChainStep) {
					if (step !== 'append-off') return;
					failed = true;
					throw new Error('failed at append-off');
				},
			}),
		).toThrow('failed at append-off');
		expect(modeOf(dir)).toBe(0o700);
		expect(said.join('\n')).toContain('could not be repaired (chattr +a failed)');
		rotateAudit(dir, drillIo(now));
		expect(modeOf(dir)).toBe(0o755);
		expect(verifyChain(dir)).toEqual({ ok: true, segments: 1, pruned: 0, problems: [] });
	});

	// review (S3): the inode RE-CHECK's EACCES (stillNamesPath) — the directory closed AFTER the
	// open, before the stat — is a rotation: reopened and waited out, never a failed line.
	test.if(process.getuid?.() !== 0)('the agent side: the inode re-check refused EACCES (closed between the open and the stat) reopens, waits it out, and the line lands once (skipped as root, which reads through any mode)', async () => {
		const dir = scratch();
		chmodSync(dir, 0o755);
		let closed = false;
		let reopened: Promise<void> = Promise.resolve();
		try {
			await appendTrailLine(
				live(dir),
				'{"n":"rechecked"}\n',
				gateSeams({
					afterOpen: async () => {
						if (closed) return;
						closed = true;
						chmodSync(dir, 0o000);
						reopened = Bun.sleep(100).then(() => chmodSync(dir, 0o755));
					},
				}),
			);
		} finally {
			await reopened;
			chmodSync(dir, 0o755);
		}
		expect(closed).toBe(true);
		expect(readFileSync(live(dir), 'utf8')).toBe('{"n":"rechecked"}\n');
	});

	test.if(process.getuid?.() !== 0)('the agent side: an append refused EACCES (the directory closed) waits it out and lands; past its deadline it fails, writing nothing (skipped as root, which reads through any mode)', async () => {
		const dir = scratch();
		chmodSync(dir, 0o755);
		chmodSync(dir, 0o000); // closed even to its owner: this account stands in for the agent
		const reopened = Bun.sleep(150).then(() => chmodSync(dir, 0o755));
		await appendTrailLine(live(dir), '{"n":"waited"}\n');
		await reopened;
		expect(readFileSync(live(dir), 'utf8')).toBe('{"n":"waited"}\n');
		chmodSync(dir, 0o000);
		try {
			await expect(appendTrailLine(live(dir), '{"n":"lost?"}\n', gateSeams({ waitMs: 100 }))).rejects.toThrow(
				/stayed closed \(EACCES\) past 100 ms/,
			);
		} finally {
			chmodSync(dir, 0o755);
		}
		expect(readFileSync(live(dir), 'utf8')).toBe('{"n":"waited"}\n');
	});
});

/**
 * RCZ-253: a crash at 'append-off' or 'linked' leaves the OLD live inode without +a until the next
 * run. That run proves the live file still begins with the capture before anything is dropped, and
 * the next swap proves it again under the lock: a rewrite in the crash window is never sealed.
 */
describe("RCZ-253: a crash with +a off, then a forgery — never sealed as intact", () => {
	const forgeries: Array<[string, (dir: string, fd: number) => void]> = [
		['truncated by path', (dir) => truncateSync(live(dir), 0)],
		['rewritten by path', (dir) => writeFileSync(live(dir), '{"forged":1}\n')],
		['rewritten in place through a descriptor held across the crash', (_dir, fd) => writeSync(fd, 'XXXX', 0)],
	];
	for (const crash of ['append-off', 'linked'] as const) {
		for (const [how, forge] of forgeries) {
			test(`crash at '${crash}', then ${how}: refused on every later run, live file and capture kept, nothing sealed, the entry says BROKEN`, async () => {
				const { runRotation } = await import('../src/audit_rotate_main');
				const dir = scratch();
				seed(dir);
				const now = { now: new Date('2026-12-06T00:00:00Z') };
				const fd = openSync(live(dir), 'r+'); // the agent's, opened before the rotation
				try {
					expect(() =>
						rotateAudit(dir, crashing(drillIo(now), crash)),
					).toThrow(`crash at ${crash}`);
					forge(dir, fd);
				} finally {
					closeSync(fd);
				}
				const forged = readFileSync(live(dir));
				for (let run = 0; run < 2; run++) {
					chmodSync(dir, 0o700); // as a crash inside the swap leaves it
					const io = drillIo(now);
					expect(() => rotateAudit(dir, io)).toThrow('no longer begins with the');
					expect(io.calls).toContain(`+a ${base(dir)}/audit.jsonl`); // the evidence made append-only
					expect(statSync(dir).mode & 0o777).toBe(0o755); // a REFUSED run reopens audit/ too
				}
				expect(existsSync(join(dir, CAPTURE_NAME))).toBe(true);
				expect(existsSync(join(dir, CHAIN_HEAD))).toBe(false);
				expect(existsSync(join(dir, SEGMENT_DIR, segmentName(1)))).toBe(false);
				expect(readFileSync(live(dir))).toEqual(forged);
				const lines: string[] = [];
				const code = runRotation(['rotate', '--audit-dir', dir], {
					uid: 0,
					rootUid: process.getuid?.() ?? 0,
					io: drillIo(now),
					lockOwner: { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 },
					out: (line: string) => lines.push(line),
					err: (line: string) => lines.push(line),
				});
				expect(code).toBe(1);
				expect(lines.join('\n')).toContain('[audit-rotate] BROKEN: the rotation refused or failed');
				expect(lines.join('\n')).toContain('— BROKEN');
			});
		}
	}

	// review r4: the evidence refusal is the run's verdict — a failing +a/reopen after it is said,
	// never thrown in its place (a finally's throw would replace it).
	test('a refused recovery whose +a then fails too: the REFUSAL is thrown, the chattr failure said, the directory left closed', () => {
		const dir = scratch();
		chmodSync(dir, 0o755);
		seed(dir);
		const now = { now: new Date('2026-12-06T00:00:00Z') };
		expect(() => rotateAudit(dir, crashing(drillIo(now), 'append-off'))).toThrow('crash at append-off');
		truncateSync(live(dir), 0);
		const io = drillIo(now);
		const said: string[] = [];
		expect(() =>
			rotateAudit(dir, {
				...io,
				attr: {
					...io.attr,
					appendOnly(path, on) {
						if (on && path === live(dir)) throw new Error('chattr +a exited 1');
						io.attr.appendOnly(path, on);
					},
				},
				say: (line) => said.push(line),
			}),
		).toThrow('no longer begins with the');
		expect(said.join('\n')).toContain('failed too — chattr +a exited 1');
		expect(statSync(dir).mode & 0o777).toBe(0o700); // never an open directory over a writable trail
		// with no refusal, the same +a failure is the run's error
		const clean = scratch();
		const io2 = drillIo(now);
		expect(() =>
			rotateAudit(clean, { ...io2, attr: { ...io2.attr, appendOnly: () => { throw new Error('chattr +a exited 1'); } } }),
		).toThrow('chattr +a exited 1');
	});

	test("a forgery AFTER the next run's proof and before its capture (the descriptor still writes): the capture refuses to replace the proof", () => {
		const dir = scratch();
		seed(dir);
		const now = { now: new Date('2026-12-06T00:00:00Z') };
		const fd = openSync(live(dir), 'r+');
		try {
			expect(() =>
				rotateAudit(dir, crashing(drillIo(now), 'append-off')),
			).toThrow('crash');
			expect(() =>
				rotateAudit(dir, {
					...drillIo(now),
					window(step: ChainStep) {
						if (step === 'locked') writeSync(fd, 'XXXX', 0); // recover proved it; now rewritten
					},
				}),
			).toThrow('no longer begins with the');
		} finally {
			closeSync(fd);
		}
		expect(existsSync(join(dir, CHAIN_HEAD))).toBe(false);
		expect(existsSync(join(dir, CAPTURE_NAME))).toBe(true);
	});

	test("an honest append after a crash at 'append-off' only adds: the next run seals the seed and the append", async () => {
		const dir = scratch();
		seed(dir);
		const now = { now: new Date('2026-12-06T00:00:00Z') };
		expect(() =>
			rotateAudit(dir, crashing(drillIo(now), 'append-off')),
		).toThrow('crash');
		await audit(entry('rules.apply'), live(dir));
		rotateAudit(dir, drillIo({ now: new Date(Date.now() + 1000) }));
		expect(verifyChain(dir)).toEqual({ ok: true, segments: 1, pruned: 0, problems: [] });
		expect(sealed(dir, 1).body).toContain('"action":"rules.apply"');
		expect(existsSync(join(dir, CAPTURE_NAME))).toBe(false);
	});

	// review (S2): dropSealing drops the capture FIRST. A crash between its two removals then leaves
	// a sealing file the head covers (removed by the next run) — never a capture beside the NEW live
	// file, which the next run would prove against it.
	test("dropSealing's order: a crash between its removals leaves no capture, the head-covered sealing file only; the next run removes it by the head, not by the stale-capture belt", () => {
		const dir = scratch();
		seed(dir);
		const now = { now: new Date('2026-12-06T00:00:00Z') };
		expect(() => rotateAudit(dir, crashing(drillIo(now), 'unsealing'))).toThrow('crash at unsealing');
		expect([existsSync(join(dir, CAPTURE_NAME)), existsSync(join(dir, SEALING_NAME))]).toEqual([false, true]);
		const said: string[] = [];
		rotateAudit(dir, { ...drillIo(now), say: (line) => said.push(line) });
		expect(said.join('\n')).toContain(`${SEALING_NAME} was already sealed as ${segmentName(1)}: removed`);
		expect(said.join('\n')).not.toContain(`${CAPTURE_NAME} was left by a crash`);
		expect(verifyChain(dir)).toEqual({ ok: true, segments: 1, pruned: 0, problems: [] });
		expect(existsSync(join(dir, SEALING_NAME))).toBe(false);
	});

	// review (S3): the state the PRE-fix dropSealing order (sealing link first, capture second) left
	// on a crash between them — an upgrade inherits it: the head sealed, no sealing file, the capture
	// of the sealed segment beside a NEW live file. It is stale: dropped and said, never proved
	// (which would refuse every run for an intact trail). A genuine capture after a head still proves.
	for (const [how, late] of [['exactly the captured bytes', ''], ['bytes past the capture too (a writer that bypassed the lock)', '{"late":1}\n']] as const) {
		test(`a capture the head already sealed (${how}), left beside the next live file: dropped and said; the trail rotates on`, async () => {
			const dir = scratch();
			seed(dir);
			const captured = readFileSync(live(dir));
			rotateAudit(dir, {
				...drillIo({ now: new Date('2026-12-06T00:00:00Z') }),
				window(step: ChainStep) {
					if (step === 'renamed' && late !== '') appendFileSync(join(dir, SEALING_NAME), late);
				},
			});
			writeFileSync(join(dir, CAPTURE_NAME), `${JSON.stringify({ bytes: captured.length, sha256: sha256(captured) })}\n`, { mode: 0o400 });
			await audit(entry('rules.apply'), live(dir));
			const said: string[] = [];
			expect(rotateAudit(dir, { ...drillIo({ now: new Date('2027-02-01T00:00:00Z') }), say: (line) => said.push(line) })?.seq).toBe(2);
			expect(said.join('\n')).toContain(`${CAPTURE_NAME} was left by a crash after ${segmentName(1)} was sealed`);
			expect(verifyChain(dir)).toEqual({ ok: true, segments: 2, pruned: 0, problems: [] });
			expect(sealed(dir, 2).body).toContain('"action":"rules.apply"');
			expect(existsSync(join(dir, CAPTURE_NAME))).toBe(false);
		});
	}

	test('after a head, a GENUINE capture (a crash at append-off, then a truncation) is still proved and refused — the stale-capture rule excuses only what the head sealed', () => {
		const dir = scratch();
		seed(dir);
		rotateAudit(dir, drillIo({ now: new Date('2026-12-06T00:00:00Z') }));
		appendFileSync(live(dir), `${JSON.stringify({ ts: '2026-12-07T00:00:00.000Z', action: 'x' })}\n`);
		const later = { now: new Date('2027-02-01T00:00:00Z') };
		expect(() => rotateAudit(dir, crashing(drillIo(later), 'append-off'))).toThrow('crash at append-off');
		truncateSync(live(dir), 0);
		expect(() => rotateAudit(dir, drillIo(later))).toThrow('no longer begins with the');
		expect(existsSync(join(dir, CAPTURE_NAME))).toBe(true);
		expect(verifyChain(dir).segments).toBe(1);
	});
});

/**
 * RCZ-047 follow-up (review, S2): a rotation KILLED inside its closed window (SIGKILL at its
 * timeout, the OOM killer, a power cut) leaves audit/ root 0700 — no in-process repair runs. The
 * agent's boot must name exactly that (never "does not exist"), and root's rotator — the unit the
 * agent unit wants and is ordered after (render/unit_agent.ts) — must reopen it before the agent
 * starts, so the agent boots without an operator.
 */
describe('RCZ-047 follow-up: a rotation killed inside its closed window, then an agent boot', () => {
	test("killed after 'append-off': the boot names the closed directory, the rotator run before the agent reopens it, the boot then passes", async () => {
		const uid = process.getuid?.() ?? 0;
		const state = join(await freshScratch('audit_kill_boot'), 'state');
		mkdirSync(state);
		chmodSync(state, 0o755);
		writeFileSync(join(state, INSTANCE_MARKER), markerContent('test'));
		for (const sub of STATE_SUBDIRS) {
			mkdirSync(join(state, sub));
			chmodSync(join(state, sub), 0o755);
		}
		const dir = join(state, AUDIT_DIR);
		writeFileSync(live(dir), `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', action: 'seed' })}\n`, { mode: 0o600 });
		dirs.push(dir);
		const cfg = { INSTANCE: 'test', STATE_ROOT: state, NODE_ENV: 'test' as const };
		const boot = () =>
			bootPreflight(cfg, {
				auditProtection: 'enforce',
				rootUid: uid, // the scratch tree is this account's: it stands in for root's
				appendOnlyProbe: () => 'append_only', // stands in for chattr +a
				auditClosedWait: { ms: 150, sleep: (ms) => Bun.sleepSync(ms) },
			});
		expect(boot).not.toThrow(); // the provisioned tree boots

		const now = { now: new Date('2026-12-06T00:00:00Z') };
		expect(() => rotateAudit(dir, crashing(drillIo(now), 'append-off'))).toThrow('crash at append-off');
		expect(statSync(dir).mode & 0o777).toBe(0o700);
		expect(boot).toThrow(/is CLOSED \(mode 700\) and stayed closed past 150 ms: .*killed inside that window/);
		expect(boot).not.toThrow(/does not exist/);

		// the boot-time path: root's rotator unit, run before the agent (Wants= + After=)
		const { runRotation } = await import('../src/audit_rotate_main');
		const lines: string[] = [];
		const code = runRotation(['rotate', '--audit-dir', dir], {
			uid: 0,
			rootUid: uid,
			io: drillIo(now),
			lockOwner: { uid, gid: process.getgid?.() ?? 0 },
			out: (line: string) => lines.push(line),
			err: (line: string) => lines.push(line),
		});
		expect([code, lines.join('\n')]).toEqual([0, expect.stringContaining('intact')]);
		expect(statSync(dir).mode & 0o777).toBe(0o755);
		expect(boot).not.toThrow();
		expect(verifyChain(dir)).toEqual({ ok: true, segments: 1, pruned: 0, problems: [] });
	});
});

/** node:fs writeSync as a filling disk answers it, for the files `under` names: one short write, then the rest or ENOSPC. */
function fillingDisk(under: (path: string) => boolean, then: 'the rest' | 'ENOSPC') {
	const realWrite = nodeFs.writeSync as (...a: unknown[]) => number;
	const realOpen = nodeFs.openSync as (...a: unknown[]) => number;
	const fds = new Set<number>();
	const seen = { short: 0 };
	const openSpy = spyOn(nodeFs, 'openSync').mockImplementation(((...args: unknown[]) => {
		const fd = realOpen(...args);
		if (under(String(args[0]))) fds.add(fd);
		else fds.delete(fd);
		return fd;
	}) as typeof nodeFs.openSync);
	const writeSpy = spyOn(nodeFs, 'writeSync').mockImplementation(((fd: number, data: unknown, ...rest: unknown[]) => {
		if (!fds.has(fd)) return realWrite(fd, data, ...rest);
		const bytes = typeof data === 'string' ? Buffer.from(data) : (data as Uint8Array);
		const offset = typeof rest[0] === 'number' && typeof data !== 'string' ? rest[0] : 0;
		if (seen.short === 0) {
			seen.short += 1;
			return realWrite(fd, bytes, offset, Math.floor((bytes.length - offset) / 2));
		}
		if (then === 'ENOSPC') throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
		return realWrite(fd, bytes, offset, bytes.length - offset);
	}) as typeof nodeFs.writeSync);
	return {
		seen,
		restore: () => {
			writeSpy.mockRestore();
			openSpy.mockRestore();
		},
	};
}

describe('RDA-572: a filling disk — no torn entry reported as written, no whole copy removed for a truncated one', () => {
	const entry = (n: number): string => `${JSON.stringify({ ts: '2026-11-02T00:00:00.000Z', actor: 'zz', action: 'rules.apply', outcome: 'ok', detail: { n } })}\n`;

	test('a short append is continued: the line is whole', async () => {
		const dir = scratch();
		const disk = fillingDisk((path) => path === live(dir), 'the rest');
		try {
			await appendTrailLine(live(dir), entry(1));
		} finally {
			disk.restore();
		}
		expect(disk.seen.short).toBe(1);
		expect(readFileSync(live(dir), 'utf8')).toBe(entry(1));
	});

	test('an append the disk cut THROWS, and the next entry starts a line of its own', async () => {
		const dir = scratch();
		await appendTrailLine(live(dir), entry(1));
		const disk = fillingDisk((path) => path === live(dir), 'ENOSPC');
		try {
			await expect(appendTrailLine(live(dir), entry(2))).rejects.toThrow('ENOSPC');
		} finally {
			disk.restore();
		}
		await appendTrailLine(live(dir), entry(3));
		expect((await readAudit(live(dir))).map((line) => line.detail?.n)).toEqual([3, 1]);
	});

	test('a segment the disk cut is not chained and its source stays; the next run seals it whole', () => {
		const dir = scratch();
		const clock = { now: new Date('2026-12-06T12:00:00.000Z') };
		writeFileSync(live(dir), entry(1) + entry(2));
		const disk = fillingDisk((path) => path.includes(`/${SEGMENT_DIR}/`), 'ENOSPC');
		try {
			expect(() => rotateAudit(dir, drillIo(clock))).toThrow('ENOSPC');
		} finally {
			disk.restore();
		}
		expect(disk.seen.short).toBe(1);
		expect(existsSync(join(dir, CHAIN_HEAD))).toBe(false);
		expect(readdirSync(join(dir, SEGMENT_DIR))).toEqual([]);
		expect(readFileSync(join(dir, SEALING_NAME), 'utf8')).toBe(entry(1) + entry(2));
		rotateAudit(dir, drillIo(clock));
		expect(verifyChain(dir)).toEqual({ ok: true, segments: 1, pruned: 0, problems: [] });
		const text = gunzipSync(readFileSync(join(dir, SEGMENT_DIR, segmentName(1)))).toString('utf8');
		expect(text.slice(text.indexOf('\n') + 1)).toBe(entry(1) + entry(2));
	});

	test('a segment that reads back otherwise than it was sealed (bytes lost without an error): refused, the source kept', () => {
		const dir = scratch();
		writeFileSync(live(dir), entry(1) + entry(2));
		const realWrite = nodeFs.writeSync as (...a: unknown[]) => number;
		const realOpen = nodeFs.openSync as (...a: unknown[]) => number;
		let segment = -1;
		const openSpy = spyOn(nodeFs, 'openSync').mockImplementation(((...args: unknown[]) => {
			const fd = realOpen(...args);
			if (String(args[0]).includes(`/${SEGMENT_DIR}/`) && String(args[0]).endsWith('.tmp')) segment = fd;
			return fd;
		}) as typeof nodeFs.openSync);
		const writeSpy = spyOn(nodeFs, 'writeSync').mockImplementation(((fd: number, data: Uint8Array, offset: number, length: number) =>
			fd === segment ? (realWrite(fd, data, offset, length - 1), length) : realWrite(fd, data, offset, length)) as typeof nodeFs.writeSync);
		try {
			expect(() => rotateAudit(dir, drillIo({ now: new Date('2026-12-06T12:00:00.000Z') }))).toThrow('does not read back as the bytes sealed');
		} finally {
			writeSpy.mockRestore();
			openSpy.mockRestore();
		}
		expect(existsSync(join(dir, CHAIN_HEAD))).toBe(false);
		expect(readFileSync(join(dir, SEALING_NAME), 'utf8')).toBe(entry(1) + entry(2));
	});
});

test("RDA-573: the verify command the root entry's header gives names the copy the unit runs", async () => {
	const { derive } = await import('../src/provision/layout');
	const { unixDeclaration } = await import('./fixtures/provision_declaration');
	const layout = derive(unixDeclaration() as never);
	const header = readFileSync(join(import.meta.dir, '../src/audit_rotate_main.ts'), 'utf8').split('*/')[0] as string;
	const root = /\(R = <host_base>(\/audit_rotator\/<instance>[^\s,)]*)/.exec(header)?.[1]?.replace('<instance>', layout.instance);
	expect(layout.auditRotatorDir.endsWith(root ?? 'no R in the header')).toBe(true);
});
